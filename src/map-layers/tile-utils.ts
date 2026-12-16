import { t } from "@/lib/translations"
import type { Tile } from "@/state/ecotwin-types"

export type TileBbox = {
  minLng: number
  minLat: number
  maxLng: number
  maxLat: number
}

export function tileCenterLngLat(x: number, y: number, zoom: number) {
  const n = 2 ** zoom
  const lng = ((x + 0.5) / n) * 360 - 180
  const latRad = Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 0.5)) / n)))
  const lat = (latRad * 180) / Math.PI
  return { lng, lat }
}

export function tileCornerLngLat(x: number, y: number, zoom: number) {
  const n = 2 ** zoom
  const lng = (x / n) * 360 - 180
  const latRad = Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n)))
  const lat = (latRad * 180) / Math.PI
  return { lng, lat }
}

export function parseTileBboxValue(value: unknown): TileBbox | null {
  if (!value) return null

  if (typeof value === "string") {
    const parsed = value
      .replace("[", "")
      .replace("]", "")
      .split(",")
      .map((part) => Number(part.trim()))
    if (parsed.length !== 4 || parsed.some((part) => !Number.isFinite(part))) return null
    return {
      minLng: parsed[0],
      minLat: parsed[1],
      maxLng: parsed[2],
      maxLat: parsed[3],
    }
  }

  if (Array.isArray(value) && value.length >= 4) {
    const parsed = value.slice(0, 4).map((part) => Number(part))
    if (parsed.some((part) => !Number.isFinite(part))) return null
    return {
      minLng: parsed[0],
      minLat: parsed[1],
      maxLng: parsed[2],
      maxLat: parsed[3],
    }
  }

  return null
}

export function parseTileBbox(tile?: Tile | null) {
  return parseTileBboxValue(tile?.bbox)
}

export function tileBounds(tile?: Tile | null): TileBbox | null {
  const bbox = parseTileBbox(tile)
  if (bbox) return bbox
  if (!tile) return null
  const { x, y, zoom } = tile
  if (
    typeof x !== "number" ||
    !Number.isFinite(x) ||
    typeof y !== "number" ||
    !Number.isFinite(y) ||
    typeof zoom !== "number" ||
    !Number.isFinite(zoom)
  ) {
    return null
  }
  const topLeft = tileCornerLngLat(x, y, zoom)
  const bottomRight = tileCornerLngLat(x + 1, y + 1, zoom)
  return {
    minLng: topLeft.lng,
    minLat: bottomRight.lat,
    maxLng: bottomRight.lng,
    maxLat: topLeft.lat,
  }
}

export function tileCenter(tile?: Tile | null) {
  const bounds = tileBounds(tile)
  if (bounds) {
    return {
      lng: (bounds.minLng + bounds.maxLng) / 2,
      lat: (bounds.minLat + bounds.maxLat) / 2,
    }
  }
  return null
}

export function tilePolygon(tile?: Tile | null): [number, number][] | null {
  const bounds = tileBounds(tile)
  if (!bounds) return null
  return [
    [bounds.minLng, bounds.maxLat],
    [bounds.maxLng, bounds.maxLat],
    [bounds.maxLng, bounds.minLat],
    [bounds.minLng, bounds.minLat],
    [bounds.minLng, bounds.maxLat],
  ]
}

export function formatTileLabel(name: string | undefined) {
  const label = name?.trim() || t("common.untitledTile")
  return label.length > 44 ? `${label.slice(0, 43)}…` : label
}
