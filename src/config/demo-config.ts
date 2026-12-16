import config from "@/config/config.json"

type DemoScenario = "baseline" | "project"

export type DemoDebugDot = {
  name: string
  lat: number
  lon: number
}

export type DemoDebugDotGroup = {
  name: string
  color: string
  dots: DemoDebugDot[]
}

export type DemoConfig = {
  tileId: string
  managementPlanId: string
  scenario: DemoScenario
  scenarioDisabledTaskIds: Record<DemoScenario, string[]>
  debugDots: DemoDebugDotGroup[]
  simulation: {
    steps: number
    lengthYears: number
    runs: number
  }
  impactControls: Array<{
    id: string
    label: string
    value: number
  }>
  mapLayers: string[]
  startingValues: Array<{
    label: string
    value: string
  }>
}

type RawDemoConfig = Partial<Omit<DemoConfig, "debugDots" | "scenarioDisabledTaskIds">> & {
  debug_dots?: unknown
  scenarioDisabledTaskIds?: unknown
}

function asDemoScenario(value: unknown): DemoScenario {
  return value === "baseline" ? "baseline" : "project"
}

function asNumber(value: unknown, fallback: number) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

function asString(value: unknown, fallback = "") {
  return typeof value === "string" ? value : fallback
}

function asStringArray(value: unknown) {
  return Array.isArray(value)
    ? value
        .map((item) => asString(item).trim())
        .filter(Boolean)
    : []
}

function asScenarioDisabledTaskIds(value: unknown): DemoConfig["scenarioDisabledTaskIds"] {
  const fallback: DemoConfig["scenarioDisabledTaskIds"] = {
    baseline: [],
    project: [],
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return fallback

  const rawIds = value as Partial<Record<DemoScenario, unknown>>
  return {
    baseline: asStringArray(rawIds.baseline),
    project: asStringArray(rawIds.project),
  }
}

function asDebugDots(value: unknown): DemoConfig["debugDots"] {
  if (!Array.isArray(value)) return []

  const groups = value
    .map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return null
      const group = item as { name?: unknown; color?: unknown; dots?: unknown }
      if (!Array.isArray(group.dots)) return null
      const dots = group.dots
        .map((dotItem) => {
          if (!dotItem || typeof dotItem !== "object" || Array.isArray(dotItem)) return null
          const dot = dotItem as { name?: unknown; lat?: unknown; lon?: unknown }
          const lat = asNumber(dot.lat, Number.NaN)
          const lon = asNumber(dot.lon, Number.NaN)
          if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null
          return {
            name: asString(dot.name),
            lat,
            lon,
          }
        })
        .filter((dot): dot is DemoDebugDot => Boolean(dot))
      if (!dots.length) return null
      return {
        name: asString(group.name, "debug"),
        color: asString(group.color, "#2563eb"),
        dots,
      }
    })
    .filter((group): group is DemoDebugDotGroup => Boolean(group))

  if (groups.length) return groups

  const legacyDots = value
    .map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return null
      const dot = item as { name?: unknown; lat?: unknown; lon?: unknown }
      const lat = asNumber(dot.lat, Number.NaN)
      const lon = asNumber(dot.lon, Number.NaN)
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null
      return {
        name: asString(dot.name),
        lat,
        lon,
      }
    })
    .filter((dot): dot is DemoDebugDot => Boolean(dot))

  return legacyDots.length ? [{ name: "mareld", color: "#2563eb", dots: legacyDots }] : []
}

const raw = config as RawDemoConfig

export const demoConfig: DemoConfig = {
  tileId: asString(raw.tileId),
  managementPlanId: asString(raw.managementPlanId),
  scenario: asDemoScenario(raw.scenario),
  scenarioDisabledTaskIds: asScenarioDisabledTaskIds(raw.scenarioDisabledTaskIds),
  debugDots: asDebugDots(raw.debug_dots),
  simulation: {
    steps: asNumber(raw.simulation?.steps, 5000),
    lengthYears: asNumber(raw.simulation?.lengthYears, 5),
    runs: asNumber(raw.simulation?.runs, 20),
  },
  impactControls: Array.isArray(raw.impactControls)
    ? raw.impactControls.map((control) => ({
        id: asString(control.id),
        label: asString(control.label, control.id),
        value: Math.max(0, Math.min(5, asNumber(control.value, 1))),
      }))
    : [],
  mapLayers: Array.isArray(raw.mapLayers) ? raw.mapLayers.map((item) => String(item)) : [],
  startingValues: Array.isArray(raw.startingValues)
    ? raw.startingValues.map((item) => ({
        label: asString(item.label),
        value: asString(item.value),
      }))
    : [],
}
