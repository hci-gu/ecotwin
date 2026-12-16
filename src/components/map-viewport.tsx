import mapboxgl from "mapbox-gl"
import type { ErrorEvent, MapLayerMouseEvent } from "mapbox-gl"
import type { LayersList, PickingInfo } from "@deck.gl/core"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import Map, {
  Layer,
  NavigationControl,
  Source,
  type MapRef,
  type ViewStateChangeEvent,
} from "react-map-gl/mapbox"
import { useAtomValue, useSetAtom } from "jotai"
import { useMatch } from "react-router-dom"

import {
  createBiomassH3HexagonLayer,
  createBiomassScreenGridLayer,
  formatTileLabel,
  MapboxDeckOverlay,
  MapboxTileOverlays,
  TILE_DOTS_LAYER_ID,
  TILE_HIT_AREA_LAYER_ID,
  tileBounds,
  tileCenter,
  tilePolygon,
  type BiomassBounds,
  type BiomassHexDatum,
  type BiomassOverlayFrame,
  type OutlineDatum,
  type TileMarkerDatum,
  type ZoomedTileLabelDatum,
} from "@/map-layers"
import {
  formatSimulationDate,
  formatSimulationDateForStep,
} from "@/lib/simulation-dates"
import { speciesIndexOf } from "@/lib/species-matching"
import {
  getManagementPlanAreaColor,
  managementPlanAreaId,
} from "@/lib/management-plan-areas"
import { t } from "@/lib/translations"
import { demoConfig } from "@/config/demo-config"
import { tileSelectionCandidateFromLngLat } from "@/lib/tile-selection"
import {
  activityAreaDrawingActiveAtom,
  activityAreaHoverPointAtom,
  activityAreaPointsAtom,
} from "@/state/activity-area-state"
import {
  tileCreationHoverCandidateAtom,
  tileCreationModeAtom,
  tileCreationSelectedCandidateAtom,
  tileCreationZoomAtom,
} from "@/state/tile-creation-state"
import {
  fetchManagementPlanByIdAtom,
  fetchTileByIdAtom,
  hoveredTileIdAtom,
  hoveredTileImageOverlayAtom,
  managementPlanByIdCacheAtom,
  managementPlansAtom,
  selectedTileIdAtom,
  simulationResultByRecordIdAtom,
  tileByIdCacheAtom,
  tilesListAtom,
} from "@/state/ecotwin-atoms"
import {
  biomassTrendAreaSelectionAtom,
  biomassVisualizationAtom,
  demoActiveSimulationIdAtom,
  selectedSimulationSpeciesAtom,
  simulationStepAtom,
  visibleManagementPlanAreaIdsAtom,
} from "@/state/simulation-ui-state"
import type { ManagementPlan, Task, Tile } from "@/state/ecotwin-types"

const mapboxAccessToken =
  import.meta.env.VITE_MAPBOX_TOKEN ??
  "set-key-in-.env-file-to-use-mapbox-gl"

const mapboxToken = mapboxAccessToken.trim()
if (mapboxToken) {
  mapboxgl.accessToken = mapboxToken
}

function decodeBase64ToArrayBuffer(b64: string) {
  const binary = atob(b64)
  const len = binary.length
  const bytes = new Uint8Array(len)
  for (let i = 0; i < len; i++) bytes[i] = binary.charCodeAt(i)
  return bytes.buffer
}

type SimpleViewState = {
  longitude: number
  latitude: number
  zoom: number
  bearing: number
  pitch: number
}

const INITIAL_VIEW_STATE: SimpleViewState = {
  longitude: 19.0,
  latitude: 57.4,
  zoom: 5,
  bearing: 0,
  pitch: 0,
}

function taskData(task?: Task) {
  const value = task?.data
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  return value
}

function normalizeTaskAreaGeometry(value: unknown) {
  const geometry = value
  if (!geometry || typeof geometry !== "object" || Array.isArray(geometry)) return null

  const candidate = geometry as {
    type?: unknown
    coordinates?: unknown
  }

  if (candidate.type !== "Polygon" || !Array.isArray(candidate.coordinates)) return null
  const firstRing = candidate.coordinates[0]
  if (!Array.isArray(firstRing) || firstRing.length < 4) return null

  const normalizedRing = firstRing
    .map((point) => {
      if (!Array.isArray(point) || point.length < 2) return null
      const lng = Number(point[0])
      const lat = Number(point[1])
      if (!Number.isFinite(lng) || !Number.isFinite(lat)) return null
      return [lng, lat] as [number, number]
    })
    .filter((point): point is [number, number] => Boolean(point))

  if (normalizedRing.length < 4) return null

  return {
    type: "Polygon" as const,
    coordinates: [normalizedRing],
  }
}

function taskAreaGeometries(task?: Task) {
  const data = taskData(task)
  const areas = Array.isArray(data?.areas)
    ? data.areas
        .map((areaItem) => normalizeTaskAreaGeometry(areaItem?.area))
        .filter((geometry): geometry is NonNullable<typeof geometry> => Boolean(geometry))
    : []

  if (areas.length) return areas

  const legacyGeometry = normalizeTaskAreaGeometry(data?.area)
  return legacyGeometry ? [legacyGeometry] : []
}

function sortPlanTasks(tasks: Task[]) {
  return [...tasks].sort((a, b) => {
    const left = a.start ?? a.created ?? ""
    const right = b.start ?? b.created ?? ""
    return left.localeCompare(right)
  })
}

function getPlanTasks(plan?: ManagementPlan | null) {
  return sortPlanTasks(plan?.expand?.tasks ?? [])
}

function getPlanTile(
  plan: ManagementPlan | null | undefined,
  getTileById: (id: string | null | undefined) => Tile | null
) {
  if (!plan) return null
  return plan.expand?.tile ?? getTileById(plan.tile) ?? null
}

function isSameAreaPoint(left: readonly [number, number], right: readonly [number, number]) {
  return left[0] === right[0] && left[1] === right[1]
}

function isActivityAreaClosed(points: readonly [number, number][]) {
  if (points.length < 4) return false
  return isSameAreaPoint(points[0], points[points.length - 1])
}

export function MapViewport() {
  const [mapError, setMapError] = useState<string | null>(null)
  const [mapLoaded, setMapLoaded] = useState(false)
  const [mapViewState, setMapViewState] = useState<SimpleViewState>(INITIAL_VIEW_STATE)
  const [tooltip, setTooltip] = useState<{ x: number; y: number; text: string } | null>(null)
  const [biomassAreaDragging, setBiomassAreaDragging] = useState(false)

  const biomassTrendAreaSelection = useAtomValue(biomassTrendAreaSelectionAtom)
  const setBiomassTrendAreaSelection = useSetAtom(biomassTrendAreaSelectionAtom)
  const biomassVisualization = useAtomValue(biomassVisualizationAtom)
  const demoActiveSimulationId = useAtomValue(demoActiveSimulationIdAtom)
  const selectedSimulationSpecies = useAtomValue(selectedSimulationSpeciesAtom)
  const visibleManagementPlanAreaIds = useAtomValue(visibleManagementPlanAreaIdsAtom)
  const tiles = useAtomValue(tilesListAtom)
  const tileByIdCache = useAtomValue(tileByIdCacheAtom)
  const managementPlans = useAtomValue(managementPlansAtom)
  const managementPlanByIdCache = useAtomValue(managementPlanByIdCacheAtom)
  const fetchManagementPlanById = useSetAtom(fetchManagementPlanByIdAtom)
  const hoveredTileId = useAtomValue(hoveredTileIdAtom)
  const setHoveredTileId = useSetAtom(hoveredTileIdAtom)
  const selectedTileId = useAtomValue(selectedTileIdAtom)
  const setSelectedTileId = useSetAtom(selectedTileIdAtom)
  const hoveredImageOverlay = useAtomValue(hoveredTileImageOverlayAtom)
  const simulationResultByRecordId = useAtomValue(simulationResultByRecordIdAtom)
  const simulationStep = useAtomValue(simulationStepAtom)
  const fetchTileById = useSetAtom(fetchTileByIdAtom)
  const tileCreationMode = useAtomValue(tileCreationModeAtom)
  const tileCreationHoverCandidate = useAtomValue(tileCreationHoverCandidateAtom)
  const tileCreationSelectedCandidate = useAtomValue(tileCreationSelectedCandidateAtom)
  const tileCreationZoom = useAtomValue(tileCreationZoomAtom)
  const setTileCreationHoverCandidate = useSetAtom(tileCreationHoverCandidateAtom)
  const setTileCreationSelectedCandidate = useSetAtom(tileCreationSelectedCandidateAtom)
  const activityAreaDrawingActive = useAtomValue(activityAreaDrawingActiveAtom)
  const activityAreaPoints = useAtomValue(activityAreaPointsAtom)
  const activityAreaHoverPoint = useAtomValue(activityAreaHoverPointAtom)
  const setActivityAreaPoints = useSetAtom(activityAreaPointsAtom)
  const setActivityAreaHoverPoint = useSetAtom(activityAreaHoverPointAtom)

  const token = mapboxToken || undefined
  const mapRef = useRef<MapRef | null>(null)

  const tileRouteMatch = useMatch("/tile/:tileId/*")
  const simulationRouteMatch = useMatch("/tile/:tileId/simulation/:simulationId")
  const managementPlanRouteMatch = useMatch("/management-plans/:planId")
  const demoRouteMatch = useMatch("/demo")
  const isDemoRoute = Boolean(demoRouteMatch)
  const routeTileId =
    tileRouteMatch?.params?.tileId ??
    (isDemoRoute ? demoConfig.tileId : undefined)
  const routeSimulationId = simulationRouteMatch?.params?.simulationId
  const routeManagementPlanId =
    managementPlanRouteMatch?.params?.planId ??
    (isDemoRoute ? demoConfig.managementPlanId : undefined)
  const isTileRoute = Boolean(tileRouteMatch || (isDemoRoute && routeTileId))
  const isSimulationRoute = Boolean(routeTileId && routeSimulationId)
  const isManagementPlanRoute = Boolean(routeManagementPlanId)
  const activeRouteSimulationId = routeSimulationId ?? (isDemoRoute ? demoActiveSimulationId ?? undefined : undefined)
  const hasBiomassSimulation = Boolean(routeTileId && activeRouteSimulationId)
  const lastRouteZoomedTileIdRef = useRef<string | null>(null)
  const lastRouteZoomedManagementPlanIdRef = useRef<string | null>(null)

  let webglSupported = true
  try {
    webglSupported = mapboxgl.supported()
  } catch {
    webglSupported = true
  }

  const tileMarkers = useMemo<TileMarkerDatum[]>(() => {
    if (!tiles?.items?.length) return []
    return tiles.items
      .map((tile) => {
        const center = tileCenter(tile)
        if (!center) return null
        return { tile, lng: center.lng, lat: center.lat, label: formatTileLabel(tile.name) }
      })
      .filter((marker): marker is TileMarkerDatum => Boolean(marker))
  }, [tiles])

  const getTileById = useCallback(
    (id: string | null | undefined) => {
      if (!id) return null
      const fromList = tiles?.items?.find((t) => t.id === id) ?? null
      return fromList ?? tileByIdCache[id] ?? null
    },
    [tileByIdCache, tiles?.items]
  )

  const activeRouteTile = useMemo(
    () => getTileById(routeTileId),
    [getTileById, routeTileId]
  )

  const visibleTileMarkers = useMemo(() => {
    if (!tileMarkers.length) return tileMarkers
    if (!isTileRoute || !routeTileId) return tileMarkers
    return tileMarkers.filter(({ tile }) => tile.id !== routeTileId)
  }, [isTileRoute, routeTileId, tileMarkers])

  const activeManagementPlan = useMemo(() => {
    if (!routeManagementPlanId) return null
    return (
      managementPlans?.find((plan) => plan.id === routeManagementPlanId) ??
      managementPlanByIdCache[routeManagementPlanId] ??
      null
    )
  }, [managementPlanByIdCache, managementPlans, routeManagementPlanId])

  const activeManagementPlanTasks = useMemo(
    () => getPlanTasks(activeManagementPlan),
    [activeManagementPlan]
  )
  const visibleManagementPlanAreaIdSet = useMemo(
    () => visibleManagementPlanAreaIds ? new Set(visibleManagementPlanAreaIds) : null,
    [visibleManagementPlanAreaIds]
  )
  const activeManagementPlanTile = useMemo(
    () => getPlanTile(activeManagementPlan, getTileById),
    [activeManagementPlan, getTileById]
  )
  const activeManagementPlanBounds = useMemo<mapboxgl.LngLatBoundsLike | null>(() => {
    if (!activeManagementPlanTile) return null
    const bounds = tileBounds(activeManagementPlanTile)
    if (!bounds) return null

    return [
      [bounds.minLng, bounds.minLat],
      [bounds.maxLng, bounds.maxLat],
    ]
  }, [activeManagementPlanTile])

  const activeOutlineTileId =
    hoveredTileId ??
    selectedTileId ??
    (isManagementPlanRoute ? activeManagementPlanTile?.id ?? null : null)

  const tileCreationHoverGeoJson = useMemo(() => {
    if (!tileCreationMode || !tileCreationHoverCandidate) return null
    return {
      type: "FeatureCollection" as const,
      features: [
        {
          type: "Feature" as const,
          geometry: {
            type: "Polygon" as const,
            coordinates: [tileCreationHoverCandidate.polygon],
          },
          properties: {},
        },
      ],
    }
  }, [tileCreationHoverCandidate, tileCreationMode])

  const tileCreationSelectedGeoJson = useMemo(() => {
    if (!tileCreationMode || !tileCreationSelectedCandidate) return null
    return {
      type: "FeatureCollection" as const,
      features: [
        {
          type: "Feature" as const,
          geometry: {
            type: "Polygon" as const,
            coordinates: [tileCreationSelectedCandidate.polygon],
          },
          properties: {},
        },
      ],
    }
  }, [tileCreationMode, tileCreationSelectedCandidate])

  useEffect(() => {
    if (!routeManagementPlanId) return
    const cachedPlan =
      managementPlans?.find((plan) => plan.id === routeManagementPlanId) ??
      managementPlanByIdCache[routeManagementPlanId] ??
      null
    if (cachedPlan?.expand?.tile || !cachedPlan) {
      if (!cachedPlan) {
        void fetchManagementPlanById({ id: routeManagementPlanId }).catch(() => {})
      }
      return
    }

    void fetchManagementPlanById({ id: routeManagementPlanId }).catch(() => {})
  }, [fetchManagementPlanById, managementPlanByIdCache, managementPlans, routeManagementPlanId])

  useEffect(() => {
    if (tileCreationMode) return
    setTileCreationHoverCandidate(null)
    setTileCreationSelectedCandidate(null)
  }, [setTileCreationHoverCandidate, setTileCreationSelectedCandidate, tileCreationMode])

  useEffect(() => {
    if (!isManagementPlanRoute) return
    if (!activeManagementPlan?.tile || activeManagementPlanTile) return
    void fetchTileById({ id: activeManagementPlan.tile }).catch(() => {})
  }, [activeManagementPlan?.tile, activeManagementPlanTile, fetchTileById, isManagementPlanRoute])

  const biomassBase = useMemo(() => {
    if (!routeTileId || !activeRouteSimulationId) return null
    const result = simulationResultByRecordId[activeRouteSimulationId]
    if (!result) return null
    const tile = getTileById(routeTileId)
    if (!tile) return null

    const shape = result.shape
    if (!Array.isArray(shape) || shape.length !== 4) return null
    const [n, h, w, s] = shape.map((v) => Number(v))
    if (![n, h, w, s].every((v) => Number.isFinite(v) && v > 0)) return null

    const steps =
      Array.isArray(result.steps) && result.steps.length === n
        ? result.steps.map((v) => Number(v))
        : Array.from({ length: n }, (_, i) => i)
    const species =
      Array.isArray(result.species) && result.species.length === s
        ? result.species
        : Array.from({ length: s }, (_, i) => `Species ${i + 1}`)

    const buffer = decodeBase64ToArrayBuffer(result.biomass_b64)
    const data = new Float32Array(buffer)
    const expected = n * h * w * s
    if (data.length < expected) return null

    const tileExtent = tileBounds(tile)
    if (!tileExtent) return null

    const bounds: BiomassBounds = {
      lngMin: tileExtent.minLng,
      lngMax: tileExtent.maxLng,
      latMin: tileExtent.minLat,
      latMax: tileExtent.maxLat,
    }

    return {
      data,
      steps,
      h,
      w,
      s,
      species,
      bounds,
      startDate: result.start_date,
      endDate: result.end_date,
      tickDurationDays: result.tick_duration_days,
    }
  }, [activeRouteSimulationId, getTileById, routeTileId, simulationResultByRecordId])

  const biomassOverlay = useMemo<BiomassOverlayFrame | null>(() => {
    if (!biomassBase) return null
    const frame = Math.max(
      0,
      Math.min(Math.floor(simulationStep), biomassBase.steps.length - 1)
    )
    const speciesIndices =
      selectedSimulationSpecies === null
        ? Array.from({ length: biomassBase.s }, (_, index) => index)
        : selectedSimulationSpecies
            .map((name) => speciesIndexOf(biomassBase.species, name))
            .filter((index) => index >= 0)
    return { ...biomassBase, frame, speciesIndices }
  }, [biomassBase, selectedSimulationSpecies, simulationStep])

  const biomassOverlaySummary = useMemo(() => {
    if (!biomassBase) return null
    const frameCount = biomassBase.steps.length
    const currentFrame = Math.max(0, Math.min(Math.floor(simulationStep), frameCount - 1))
    const currentStep = biomassBase.steps[currentFrame] ?? 0
    const lastStep = biomassBase.steps[frameCount - 1] ?? currentStep
    const currentDate = formatSimulationDateForStep(
      currentStep,
      biomassBase.startDate,
      biomassBase.tickDurationDays
    )
    const lastDate =
      formatSimulationDate(biomassBase.endDate) ??
      formatSimulationDateForStep(
        lastStep,
        biomassBase.startDate,
        biomassBase.tickDurationDays
      )
    return {
      frameCount,
      currentFrame,
      currentStep,
      lastStep,
      currentDate,
      lastDate,
      speciesCount: biomassBase.s,
      gridLabel: `${biomassBase.w}x${biomassBase.h}`,
    }
  }, [biomassBase, simulationStep])

  useEffect(() => {
    const routeZoomKey = routeTileId
      ? `${routeTileId}:${isDemoRoute ? "demo" : isSimulationRoute ? "simulation" : "tile"}`
      : null

    if (!routeTileId) {
      lastRouteZoomedTileIdRef.current = null
      return
    }

    if (!mapLoaded) return
    if (lastRouteZoomedTileIdRef.current === routeZoomKey) return

    const tile = getTileById(routeTileId)
    if (!tile) return

    const mapRefValue = mapRef.current
    if (!mapRefValue) return
    const map = mapRefValue.getMap?.()
    if (!map) return

    let canceled = false
    let retryTimer: number | null = null
    const tileExtent = tileBounds(tile)
    if (!tileExtent) return
    const bounds: mapboxgl.LngLatBoundsLike = [
      [tileExtent.minLng, tileExtent.minLat],
      [tileExtent.maxLng, tileExtent.maxLat],
    ]

    const attemptZoom = () => {
      if (canceled) return
      if (lastRouteZoomedTileIdRef.current === routeZoomKey) return
      try {
        if (!map.isStyleLoaded?.() || !map.loaded?.()) {
          retryTimer = window.setTimeout(attemptZoom, 120)
          return
        }
        const container = map.getContainer?.()
        const containerWidth = container?.clientWidth ?? window.innerWidth
        const demoLeftInset = 336
        const demoTileWidth = Math.min(
          Math.max(384, window.innerHeight - 208),
          Math.max(384, Math.min(window.innerHeight - 208, containerWidth - 32 - 320 - 416))
        )
        const demoRightInset = Math.max(544, containerWidth - demoLeftInset - demoTileWidth)
        mapRefValue.fitBounds(bounds, {
          padding: isDemoRoute
            ? {
                top: 128,
                right: demoRightInset,
                bottom: 24,
                left: demoLeftInset,
              }
            : isSimulationRoute
              ? {
                  top: 80,
                  right: Math.max(80, Math.floor(containerWidth * 0.24) + 24),
                  bottom: 80,
                  left: 80,
                }
              : 80,
          duration: 800,
        })
        lastRouteZoomedTileIdRef.current = routeZoomKey
      } catch {
        retryTimer = window.setTimeout(attemptZoom, 120)
      }
    }

    attemptZoom()

    return () => {
      canceled = true
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer)
      }
    }
  }, [getTileById, isDemoRoute, isSimulationRoute, mapLoaded, routeTileId])

  useEffect(() => {
    if (isDemoRoute || !isManagementPlanRoute || !routeManagementPlanId) {
      lastRouteZoomedManagementPlanIdRef.current = null
      return
    }

    if (!mapLoaded || !activeManagementPlanBounds) return
    if (lastRouteZoomedManagementPlanIdRef.current === routeManagementPlanId) return

    const mapRefValue = mapRef.current
    if (!mapRefValue) return
    const map = mapRefValue.getMap?.()
    if (!map) return

    let canceled = false
    let retryTimer: number | null = null
    const attemptZoom = () => {
      if (canceled) return
      if (lastRouteZoomedManagementPlanIdRef.current === routeManagementPlanId) return
      try {
        if (!map.isStyleLoaded?.() || !map.loaded?.()) {
          retryTimer = window.setTimeout(attemptZoom, 120)
          return
        }
        const container = map.getContainer?.()
        const containerWidth = container?.clientWidth ?? window.innerWidth
        mapRefValue.fitBounds(activeManagementPlanBounds, {
          padding: {
            top: 72,
            right: Math.max(72, Math.floor(containerWidth * 0.5) + 24),
            bottom: 72,
            left: 72,
          },
          duration: 800,
        })
        lastRouteZoomedManagementPlanIdRef.current = routeManagementPlanId
      } catch {
        retryTimer = window.setTimeout(attemptZoom, 120)
      }
    }

    attemptZoom()

    return () => {
      canceled = true
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer)
      }
    }
  }, [activeManagementPlanBounds, isDemoRoute, isManagementPlanRoute, mapLoaded, routeManagementPlanId])

  const hoveredImageOverlaySource = useMemo(() => {
    if (!hoveredImageOverlay) return null
    const tile = getTileById(hoveredImageOverlay.tileId)
    if (!tile) return null

    const bounds = tileBounds(tile)
    if (!bounds) return null

    const coordinates: mapboxgl.ImageSourceSpecification["coordinates"] = [
      [bounds.minLng, bounds.maxLat],
      [bounds.maxLng, bounds.maxLat],
      [bounds.maxLng, bounds.minLat],
      [bounds.minLng, bounds.minLat],
    ]

    return {
      url: hoveredImageOverlay.url,
      opacity: hoveredImageOverlay.opacity ?? 0.8,
      resampling: hoveredImageOverlay.resampling ?? "linear",
      coordinates,
    }
  }, [getTileById, hoveredImageOverlay])

  const activeOutlinePolygon = useMemo<OutlineDatum | null>(() => {
    if (!activeOutlineTileId) return null
    const tile = getTileById(activeOutlineTileId)
    if (!tile) return null

    const polygon = tilePolygon(tile)
    if (!polygon) return null

    return { tile, polygon }
  }, [activeOutlineTileId, getTileById])

  const zoomedTileLabel = useMemo<ZoomedTileLabelDatum | null>(() => {
    if (!isTileRoute || !routeTileId) return null
    const tile = getTileById(routeTileId)
    if (!tile) return null
    const bounds = tileBounds(tile)
    if (!bounds) return null
    return {
      tile,
      lng: bounds.minLng,
      lat: bounds.maxLat,
      label: formatTileLabel(tile.name),
    }
  }, [getTileById, isTileRoute, routeTileId])

  const biomassTrendAreaGeoJson = useMemo(() => {
    if (!isSimulationRoute || !biomassTrendAreaSelection.enabled || !activeRouteTile) return null
    const bounds = tileBounds(activeRouteTile)
    if (!bounds) return null
    const lngSpan = bounds.maxLng - bounds.minLng
    const latSpan = bounds.maxLat - bounds.minLat
    const left = Math.max(0, Math.min(1, biomassTrendAreaSelection.left))
    const top = Math.max(0, Math.min(1, biomassTrendAreaSelection.top))
    const right = Math.max(left, Math.min(1, left + biomassTrendAreaSelection.width))
    const bottom = Math.max(top, Math.min(1, top + biomassTrendAreaSelection.height))
    const minLng = bounds.minLng + left * lngSpan
    const maxLng = bounds.minLng + right * lngSpan
    const maxLat = bounds.maxLat - top * latSpan
    const minLat = bounds.maxLat - bottom * latSpan

    return {
      type: "FeatureCollection" as const,
      features: [
        {
          type: "Feature" as const,
          properties: {},
          geometry: {
            type: "Polygon" as const,
            coordinates: [
              [
                [minLng, maxLat],
                [maxLng, maxLat],
                [maxLng, minLat],
                [minLng, minLat],
                [minLng, maxLat],
              ],
            ],
          },
        },
      ],
    }
  }, [activeRouteTile, biomassTrendAreaSelection, isSimulationRoute])

  const savedActivityAreaGeoJson = useMemo(() => {
    if (!isManagementPlanRoute || !activeManagementPlanTasks.length) return null

    const features = activeManagementPlanTasks
      .flatMap((task) => {
        const geometries = taskAreaGeometries(task)
        return geometries
          .map((geometry, index) => {
            const areaId = managementPlanAreaId(task.id, index)
            if (visibleManagementPlanAreaIdSet && !visibleManagementPlanAreaIdSet.has(areaId)) {
              return null
            }

            return {
              type: "Feature" as const,
              properties: {
                areaId,
                taskId: task.id,
                taskName: task.name || t("common.untitledActivity"),
                areaIndex: index,
                taskType: task.type,
                areaColor: getManagementPlanAreaColor(task.type),
              },
              geometry,
            }
          })
          .filter((feature): feature is NonNullable<typeof feature> => Boolean(feature))
      })

    if (!features.length) return null

    return {
      type: "FeatureCollection" as const,
      features,
    }
  }, [activeManagementPlanTasks, isManagementPlanRoute, visibleManagementPlanAreaIdSet])

  const savedActivityAreaLabelsGeoJson = useMemo(() => {
    if (!isManagementPlanRoute || !activeManagementPlanTasks.length) return null

    const features = activeManagementPlanTasks
      .flatMap((task) => {
        const data = taskData(task)
        const summaries = Array.isArray(data?.areas) && data.areas.length
          ? data.areas.map((areaItem) => areaItem?.areaSummary)
          : [data?.areaSummary]

        return summaries.map((summary, index) => {
        const areaId = managementPlanAreaId(task.id, index)
        if (visibleManagementPlanAreaIdSet && !visibleManagementPlanAreaIdSet.has(areaId)) {
          return null
        }

        const centroid = summary?.centroid
        if (
          !centroid ||
          typeof centroid.lng !== "number" ||
          !Number.isFinite(centroid.lng) ||
          typeof centroid.lat !== "number" ||
          !Number.isFinite(centroid.lat)
        ) {
          return null
        }

        return {
          type: "Feature" as const,
          properties: {
            label:
              summaries.length > 1
                ? `${task.name || t("common.untitledActivity")} ${index + 1}`
                : task.name || t("common.untitledActivity"),
          },
          geometry: {
            type: "Point" as const,
            coordinates: [centroid.lng, centroid.lat] as [number, number],
          },
        }
        })
      })
      .filter((feature): feature is NonNullable<typeof feature> => Boolean(feature))

    if (!features.length) return null

    return {
      type: "FeatureCollection" as const,
      features,
    }
  }, [activeManagementPlanTasks, isManagementPlanRoute, visibleManagementPlanAreaIdSet])

  const draftActivityAreaFillGeoJson = useMemo(() => {
    if (!activityAreaDrawingActive || activityAreaPoints.length < 3) return null
    return {
      type: "FeatureCollection" as const,
      features: [
        {
          type: "Feature" as const,
          properties: {},
          geometry: {
            type: "Polygon" as const,
            coordinates: [[...activityAreaPoints, activityAreaPoints[0]]],
          },
        },
      ],
    }
  }, [activityAreaDrawingActive, activityAreaPoints])

  const draftActivityAreaLineGeoJson = useMemo(() => {
    if (!activityAreaDrawingActive || !activityAreaPoints.length) return null

    const coordinates = [...activityAreaPoints]
    if (activityAreaHoverPoint) {
      coordinates.push(activityAreaHoverPoint)
    }
    if (coordinates.length < 2) return null

    return {
      type: "FeatureCollection" as const,
      features: [
        {
          type: "Feature" as const,
          properties: {},
          geometry: {
            type: "LineString" as const,
            coordinates,
          },
        },
      ],
    }
  }, [activityAreaDrawingActive, activityAreaHoverPoint, activityAreaPoints])

  const draftActivityAreaPointsGeoJson = useMemo(() => {
    if (!activityAreaDrawingActive || !activityAreaPoints.length) return null
    return {
      type: "FeatureCollection" as const,
      features: activityAreaPoints.map((point, index) => ({
        type: "Feature" as const,
        properties: {
          index: index + 1,
        },
        geometry: {
          type: "Point" as const,
          coordinates: point,
        },
      })),
    }
  }, [activityAreaDrawingActive, activityAreaPoints])

  const debugDotsGeoJson = useMemo(() => {
    if (!demoConfig.debugDots.length) return null
    const features = demoConfig.debugDots.flatMap((group) =>
      group.dots.map((dot) => ({
        type: "Feature" as const,
        properties: {
          groupName: group.name,
          name: dot.name,
          color: group.color,
        },
        geometry: {
          type: "Point" as const,
          coordinates: [dot.lon, dot.lat] as [number, number],
        },
      }))
    )
    if (!features.length) return null
    return {
      type: "FeatureCollection" as const,
      features,
    }
  }, [])

  const deckLayers = useMemo<LayersList>(() => {
    const layers: LayersList = []

    const biomassLayer =
      biomassVisualization === "h3Hexagon"
        ? createBiomassH3HexagonLayer(biomassOverlay, mapViewState.zoom)
        : createBiomassScreenGridLayer(biomassOverlay)
    if (biomassLayer) {
      layers.push(biomassLayer)
    }

    return layers
  }, [
    biomassOverlay,
    biomassVisualization,
    mapViewState.zoom,
  ])

  const getTooltipText = useCallback((info: PickingInfo) => {
    if (info.layer?.id === "biomass-screen-grid") {
      const obj = info.object as { value?: number; count?: number } | null
      const v = obj?.value
      const c = obj?.count
      if (typeof v !== "number") return null
      const countLabel = typeof c === "number" ? ` (${c})` : ""
      return `Biomass: ${v.toFixed(2)}${countLabel}`
    }

    if (info.layer?.id === "biomass-h3-hex") {
      const obj = info.object as BiomassHexDatum | null
      if (!obj) return null
      return `${obj.species} biomass: ${obj.count.toFixed(2)}`
    }

    return null
  }, [])

  const onDeckHover = useCallback(
    (info: PickingInfo) => {
      const text = getTooltipText(info)
      if (!text) {
        setTooltip(null)
        return
      }
      if (typeof info.x !== "number" || typeof info.y !== "number") {
        setTooltip(null)
        return
      }
      setTooltip({ x: info.x, y: info.y, text })
    },
    [getTooltipText]
  )

  const overlayProps = useMemo(() => {
    return {
      interleaved: false,
      layers: deckLayers,
      onHover: onDeckHover,
    }
  }, [deckLayers, onDeckHover])

  useEffect(() => {
    if (!hasBiomassSimulation) return
    if (!mapLoaded) return

    const map = mapRef.current?.getMap?.()
    if (!map) return

    const targetPitch = biomassVisualization === "h3Hexagon" ? 55 : 0
    const currentPitch = map.getPitch?.() ?? 0
    if (Math.abs(currentPitch - targetPitch) < 0.5) return

    map.easeTo({
      pitch: targetPitch,
      duration: 900,
      easing: (t) => t * t * (3 - 2 * t),
    })
  }, [biomassVisualization, hasBiomassSimulation, mapLoaded])

  const onMove = useCallback((evt: ViewStateChangeEvent) => {
    const vs = evt.viewState
    setMapViewState({
      longitude: vs.longitude,
      latitude: vs.latitude,
      zoom: vs.zoom,
      bearing: vs.bearing,
      pitch: vs.pitch,
    })
  }, [])

  const updateBiomassTrendAreaFromLngLat = useCallback(
    (lng: number, lat: number) => {
      if (!activeRouteTile || !biomassTrendAreaSelection.enabled) return
      const bounds = tileBounds(activeRouteTile)
      if (!bounds) return
      const lngSpan = bounds.maxLng - bounds.minLng
      const latSpan = bounds.maxLat - bounds.minLat
      if (!lngSpan || !latSpan) return

      const centerX = (lng - bounds.minLng) / lngSpan
      const centerY = (bounds.maxLat - lat) / latSpan
      const width = Math.max(0.02, Math.min(1, biomassTrendAreaSelection.width))
      const height = Math.max(0.02, Math.min(1, biomassTrendAreaSelection.height))
      setBiomassTrendAreaSelection((prev) => ({
        ...prev,
        left: Math.max(0, Math.min(1 - width, centerX - width / 2)),
        top: Math.max(0, Math.min(1 - height, centerY - height / 2)),
        width,
        height,
      }))
    },
    [activeRouteTile, biomassTrendAreaSelection, setBiomassTrendAreaSelection]
  )

  const onTileMouseMove = useCallback(
    (evt: MapLayerMouseEvent) => {
      if (biomassAreaDragging && isSimulationRoute && biomassTrendAreaSelection.enabled) {
        updateBiomassTrendAreaFromLngLat(evt.lngLat.lng, evt.lngLat.lat)
        setHoveredTileId(null)
        return
      }

      if (tileCreationMode && !isTileRoute && !isManagementPlanRoute) {
        setHoveredTileId(null)
        setTileCreationHoverCandidate(
          tileSelectionCandidateFromLngLat(evt.lngLat.lng, evt.lngLat.lat, tileCreationZoom)
        )
        return
      }

      if (activityAreaDrawingActive) {
        setHoveredTileId(null)
        if (isActivityAreaClosed(activityAreaPoints)) {
          setActivityAreaHoverPoint(null)
          return
        }
        setActivityAreaHoverPoint([evt.lngLat.lng, evt.lngLat.lat])
        return
      }

      const f = evt.features?.[0]
      const id = f?.properties?.tileId
      setHoveredTileId(typeof id === "string" ? id : null)
    },
    [
      activityAreaDrawingActive,
      activityAreaPoints,
      biomassAreaDragging,
      biomassTrendAreaSelection.enabled,
      isManagementPlanRoute,
      isSimulationRoute,
      isTileRoute,
      setActivityAreaHoverPoint,
      setHoveredTileId,
      setTileCreationHoverCandidate,
      tileCreationMode,
      tileCreationZoom,
      updateBiomassTrendAreaFromLngLat,
    ]
  )

  const onTileMouseDown = useCallback(
    (evt: MapLayerMouseEvent) => {
      if (!isSimulationRoute || !biomassTrendAreaSelection.enabled) return
      setBiomassAreaDragging(true)
      updateBiomassTrendAreaFromLngLat(evt.lngLat.lng, evt.lngLat.lat)
    },
    [biomassTrendAreaSelection.enabled, isSimulationRoute, updateBiomassTrendAreaFromLngLat]
  )

  const onTileMouseUp = useCallback(() => {
    setBiomassAreaDragging(false)
  }, [])

  const onTileClick = useCallback(
    (evt: MapLayerMouseEvent) => {
      if (isSimulationRoute && biomassTrendAreaSelection.enabled) {
        updateBiomassTrendAreaFromLngLat(evt.lngLat.lng, evt.lngLat.lat)
        return
      }

      if (tileCreationMode && !isTileRoute && !isManagementPlanRoute) {
        setSelectedTileId(null)
        setTileCreationSelectedCandidate(
          tileSelectionCandidateFromLngLat(evt.lngLat.lng, evt.lngLat.lat, tileCreationZoom)
        )
        return
      }

      if (activityAreaDrawingActive) {
        const clickPoint: [number, number] = [evt.lngLat.lng, evt.lngLat.lat]
        setActivityAreaPoints((prev) => {
          if (isActivityAreaClosed(prev)) return prev
          if (prev.length >= 3) {
            const map = mapRef.current?.getMap?.()
            const firstPoint = prev[0]
            if (map && firstPoint) {
              const projectedFirst = map.project(firstPoint)
              const projectedClick = map.project(clickPoint)
              const distance = Math.hypot(
                projectedClick.x - projectedFirst.x,
                projectedClick.y - projectedFirst.y
              )
              if (distance <= 18) {
                return [...prev, firstPoint]
              }
            }
          }
          return [...prev, clickPoint]
        })
        return
      }

      const f = evt.features?.[0]
      const id = f?.properties?.tileId
      if (typeof id === "string") setSelectedTileId(id)
    },
    [
      activityAreaDrawingActive,
      biomassTrendAreaSelection.enabled,
      isManagementPlanRoute,
      isSimulationRoute,
      isTileRoute,
      setActivityAreaPoints,
      setSelectedTileId,
      setTileCreationSelectedCandidate,
      tileCreationMode,
      tileCreationZoom,
      updateBiomassTrendAreaFromLngLat,
    ]
  )

  const mapStyleContent = mapLoaded
  const shouldRenderDeckOverlay = mapLoaded && deckLayers.length > 0

  return (
    <div className="absolute inset-0">
      {webglSupported ? (
        <>
          <Map
            ref={mapRef}
            mapboxAccessToken={token}
            mapLib={mapboxgl}
            projection="mercator"
            initialViewState={INITIAL_VIEW_STATE}
            onMove={onMove}
            onMouseMove={onTileMouseMove}
            onMouseDown={onTileMouseDown}
            onMouseUp={onTileMouseUp}
            onClick={onTileClick}
            interactiveLayerIds={[TILE_HIT_AREA_LAYER_ID, TILE_DOTS_LAYER_ID]}
            scrollZoom={!isTileRoute}
            dragPan={!isTileRoute}
            dragRotate={!isTileRoute}
            doubleClickZoom={!isTileRoute && !activityAreaDrawingActive}
            touchZoomRotate={!isTileRoute}
            keyboard={!isTileRoute}
            cursor={
              tileCreationMode && !isTileRoute && !isManagementPlanRoute
                ? "crosshair"
                : biomassTrendAreaSelection.enabled && isSimulationRoute
                  ? biomassAreaDragging
                    ? "grabbing"
                    : "crosshair"
                : activityAreaDrawingActive
                ? "crosshair"
                : hoveredTileId
                  ? "pointer"
                  : isTileRoute
                    ? "default"
                    : "grab"
            }
            mapStyle="mapbox://styles/sebastianait/cmj9rorhf004b01s9fj9m1ynh"
            attributionControl={false}
            style={{ width: "100%", height: "100%" }}
            onLoad={() => {
              setMapLoaded(true)
            }}
            onError={(e: ErrorEvent) => {
              const message = e.error?.message ?? t("map.mapError")
              setMapError(message)
              console.error(e.error ?? e)
            }}
          >
            {mapStyleContent ? (
              <>
                {hoveredImageOverlaySource ? (
                  <Source
                    id="hovered-tile-image"
                    type="image"
                    url={hoveredImageOverlaySource.url}
                    coordinates={hoveredImageOverlaySource.coordinates}
                  >
                    <Layer
                      id="hovered-tile-image-layer"
                      type="raster"
                      paint={{
                        "raster-opacity": hoveredImageOverlaySource.opacity,
                        "raster-resampling": hoveredImageOverlaySource.resampling,
                      }}
                    />
                  </Source>
                ) : null}

                <MapboxTileOverlays
                  visibleTileMarkers={visibleTileMarkers}
                  hoveredTileId={hoveredTileId}
                  selectedTileId={selectedTileId}
                  activeOutlinePolygon={activeOutlinePolygon}
                  zoomedTileLabel={zoomedTileLabel}
                />

                {biomassTrendAreaGeoJson ? (
                  <Source id="biomass-trend-area" type="geojson" data={biomassTrendAreaGeoJson}>
                    <Layer
                      id="biomass-trend-area-fill"
                      type="fill"
                      paint={{
                        "fill-color": "#0f766e",
                        "fill-opacity": 0.16,
                      }}
                    />
                    <Layer
                      id="biomass-trend-area-line"
                      type="line"
                      paint={{
                        "line-color": "#0f766e",
                        "line-width": 2,
                      }}
                    />
                  </Source>
                ) : null}

                {debugDotsGeoJson ? (
                  <Source id="debug-dots" type="geojson" data={debugDotsGeoJson}>
                    <Layer
                      id="debug-dots-layer"
                      type="circle"
                      paint={{
                        "circle-radius": 6,
                        "circle-color": ["get", "color"],
                        "circle-opacity": 1,
                        "circle-pitch-alignment": "viewport",
                        "circle-pitch-scale": "viewport",
                        "circle-stroke-color": "#ffffff",
                        "circle-stroke-width": 2,
                      }}
                    />
                  </Source>
                ) : null}

                {tileCreationHoverGeoJson ? (
                  <Source id="tile-creation-hover" type="geojson" data={tileCreationHoverGeoJson}>
                    <Layer
                      id="tile-creation-hover-fill"
                      type="fill"
                      paint={{
                        "fill-color": "#1d4ed8",
                        "fill-opacity": 0.08,
                      }}
                    />
                    <Layer
                      id="tile-creation-hover-line"
                      type="line"
                      paint={{
                        "line-color": "#1d4ed8",
                        "line-width": 2,
                        "line-dasharray": [2, 1],
                      }}
                    />
                  </Source>
                ) : null}

                {tileCreationSelectedGeoJson ? (
                  <Source id="tile-creation-selected" type="geojson" data={tileCreationSelectedGeoJson}>
                    <Layer
                      id="tile-creation-selected-fill"
                      type="fill"
                      paint={{
                        "fill-color": "#14532d",
                        "fill-opacity": 0.12,
                      }}
                    />
                    <Layer
                      id="tile-creation-selected-line"
                      type="line"
                      paint={{
                        "line-color": "#14532d",
                        "line-width": 3,
                      }}
                    />
                  </Source>
                ) : null}

                {savedActivityAreaGeoJson ? (
                  <Source id="saved-activity-areas" type="geojson" data={savedActivityAreaGeoJson}>
                    <Layer
                      id="saved-activity-areas-fill"
                      type="fill"
                      paint={{
                        "fill-color": ["get", "areaColor"],
                        "fill-opacity": 0.1,
                      }}
                    />
                    <Layer
                      id="saved-activity-areas-line"
                      type="line"
                      paint={{
                        "line-color": ["get", "areaColor"],
                        "line-width": 2,
                      }}
                    />
                  </Source>
                ) : null}

                {savedActivityAreaLabelsGeoJson ? (
                  <Source id="saved-activity-area-labels" type="geojson" data={savedActivityAreaLabelsGeoJson}>
                    <Layer
                      id="saved-activity-area-labels-layer"
                      type="symbol"
                      layout={{
                        "text-field": ["get", "label"],
                        "text-size": 12,
                        "text-offset": [0, -1.2],
                        "text-anchor": "bottom",
                      }}
                      paint={{
                        "text-color": "#3f3f46",
                        "text-halo-color": "#ffffff",
                        "text-halo-width": 1.25,
                      }}
                    />
                  </Source>
                ) : null}

                {draftActivityAreaFillGeoJson ? (
                  <Source id="draft-activity-area-fill" type="geojson" data={draftActivityAreaFillGeoJson}>
                    <Layer
                      id="draft-activity-area-fill-layer"
                      type="fill"
                      paint={{
                        "fill-color": "#4f7865",
                        "fill-opacity": 0.5,
                      }}
                    />
                  </Source>
                ) : null}

                {draftActivityAreaLineGeoJson ? (
                  <Source id="draft-activity-area-line" type="geojson" data={draftActivityAreaLineGeoJson}>
                    <Layer
                      id="draft-activity-area-line-layer"
                      type="line"
                      paint={{
                        "line-color": "#4f7865",
                        "line-width": 3,
                        "line-dasharray": [1.4, 1],
                      }}
                    />
                  </Source>
                ) : null}

                {draftActivityAreaPointsGeoJson ? (
                  <Source id="draft-activity-area-points" type="geojson" data={draftActivityAreaPointsGeoJson}>
                    <Layer
                      id="draft-activity-area-points-layer"
                      type="circle"
                      paint={{
                        "circle-radius": 5,
                        "circle-color": "#ffffff",
                        "circle-stroke-color": "#4f7865",
                        "circle-stroke-width": 2,
                      }}
                    />
                  </Source>
                ) : null}

                {shouldRenderDeckOverlay ? <MapboxDeckOverlay {...overlayProps} /> : null}
              </>
            ) : null}

            {!isTileRoute ? (
              <NavigationControl position="bottom-right" showCompass={false} />
            ) : null}
          </Map>

          {tooltip ? (
            <div
              className="pointer-events-none absolute z-30 rounded-md bg-zinc-900/95 px-2 py-1 text-[11px] font-medium text-white shadow-sm"
              style={{
                left: tooltip.x + 12,
                top: tooltip.y + 12,
                maxWidth: "min(360px, 90vw)",
              }}
            >
              {tooltip.text}
            </div>
          ) : null}

          {isSimulationRoute && biomassOverlaySummary ? (
            <div className="pointer-events-none absolute left-4 top-4 z-20 rounded-md bg-white/90 px-3 py-2 shadow-sm ring-1 ring-black/10 backdrop-blur">
              <div className="text-[11px] font-semibold text-zinc-900">
                Biomass loaded
              </div>
              <div className="mt-1 text-[10px] leading-4 text-zinc-600">
                {biomassOverlaySummary.frameCount} samples · {biomassOverlaySummary.speciesCount} species
                <br />
                {biomassOverlaySummary.currentDate && biomassOverlaySummary.lastDate
                  ? `${biomassOverlaySummary.currentDate} / ${biomassOverlaySummary.lastDate}`
                  : `sample ${biomassOverlaySummary.currentFrame + 1} / ${biomassOverlaySummary.frameCount}`}{" "}
                · grid{" "}
                {biomassOverlaySummary.gridLabel}
              </div>
            </div>
          ) : null}
        </>
      ) : (
        <div className="grid h-full w-full place-items-center bg-white text-sm text-zinc-700">
          WebGL not available, map cannot render.
        </div>
      )}

      {mapError ? (
        <div className="absolute right-4 top-4 z-20 max-w-[min(520px,90vw)] rounded-md bg-white/95 px-3 py-2 text-sm text-zinc-900 shadow-sm">
          {mapError}
        </div>
      ) : null}
    </div>
  )
}
