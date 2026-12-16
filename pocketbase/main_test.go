package main

import (
	"bytes"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"

	"github.com/pocketbase/pocketbase/core"
	"github.com/pocketbase/pocketbase/tools/router"
)

func TestApplyDisabledSimulationTasksRemovesMatchingActivities(t *testing.T) {
	input := &normalizedSimulationInput{
		Activities: []normalizedActivityInput{
			{ID: "keep", Name: "Keep"},
			{ID: "2ozfhkbzh8d6oxi", Name: "Disabled"},
		},
	}

	applyDisabledSimulationTasks(map[string]any{
		"disabledTaskIds": []any{"2ozfhkbzh8d6oxi"},
	}, input)

	if len(input.Activities) != 1 {
		t.Fatalf("expected one enabled activity, got %d", len(input.Activities))
	}
	if input.Activities[0].ID != "keep" {
		t.Fatalf("expected disabled task to be removed, got %+v", input.Activities)
	}
}

func TestInferenceModelsToAgentsMapsModelMetadata(t *testing.T) {
	agents := inferenceModelsToAgents([]inferenceModelSummary{
		{
			ID:      "baltic-default",
			Name:    "Mareld2",
			Files:   []string{"cod.npz"},
			Species: []string{"codfish", "seals"},
		},
		{
			ID:      "empty-model",
			Species: []string{"phytoplankton"},
		},
	})

	if len(agents) != 2 {
		t.Fatalf("expected two agents, got %d", len(agents))
	}
	if agents[0].Name != "baltic-default" || agents[0].Kind != "single" {
		t.Fatalf("unexpected first agent mapping: %+v", agents[0])
	}
	if agents[1].Kind != "empty" {
		t.Fatalf("expected model without files to map to empty, got %+v", agents[1])
	}
	if agents[0].Species[1] != "seals" {
		t.Fatalf("expected species to be copied from model, got %+v", agents[0].Species)
	}
}

func TestBuildInferenceRunRequestUsesModelSpeciesAndSkipsPressures(t *testing.T) {
	query := url.Values{}
	query.Set("max_steps", "730")
	query.Set("sample_every", "10")
	query.Set("runs", "20")

	request := buildInferenceRunRequest(
		"run-123",
		inferenceModelSummary{
			ID:      "baltic-default",
			Species: []string{"benthic_community", "phytoplankton"},
		},
		&normalizedSimulationInput{
			TileBBox:         "[11.1,57.7,11.2,57.8]",
			TickDurationDays: 1,
			SimulationTicks:  365,
			SampleEvery:      4,
			PlanStart:        "2026-01-01",
			PlanEnd:          "2027-01-01",
		},
		query,
		map[string]any{"runs": 5},
		123,
		100,
		100,
	)

	species := request["species"].([]string)
	if len(species) != 2 || species[0] != "benthic_community" {
		t.Fatalf("expected model species in request, got %+v", species)
	}

	pressures := request["pressures"].([]any)
	if len(pressures) != 0 {
		t.Fatalf("expected pressures to be skipped for first integration, got %+v", pressures)
	}

	timeCfg := request["time"].(map[string]any)
	if timeCfg["max_steps"] != 730 || timeCfg["sample_every"] != 10 {
		t.Fatalf("expected query timeline overrides, got %+v", timeCfg)
	}

	output := request["output"].(map[string]any)
	if output["replicates"] != 20 {
		t.Fatalf("expected query run count to override options, got %+v", output)
	}
	if request["seed"] != int64(123) {
		t.Fatalf("expected seed to be included in request, got %+v", request["seed"])
	}
}

func TestInferenceSeedPrefersExplicitSeedAndStabilizesDemoCacheKey(t *testing.T) {
	query := url.Values{}
	query.Set("seed", "123")
	got := inferenceSeed(query, map[string]any{"seed": 456, "demoCacheKey": "demo-a"}, "sim-a")
	if got != 123 {
		t.Fatalf("expected query seed to win, got %d", got)
	}

	optionsSeed := inferenceSeed(url.Values{}, map[string]any{"seed": "456"}, "sim-a")
	if optionsSeed != 456 {
		t.Fatalf("expected options seed to be used, got %d", optionsSeed)
	}

	first := inferenceSeed(url.Values{}, map[string]any{"demoCacheKey": "demo-a"}, "sim-a")
	second := inferenceSeed(url.Values{}, map[string]any{"demoCacheKey": "demo-a"}, "sim-b")
	if first != second {
		t.Fatalf("expected same demo cache key to produce stable seed, got %d and %d", first, second)
	}

	different := inferenceSeed(url.Values{}, map[string]any{"demoCacheKey": "demo-b"}, "sim-a")
	if different == first {
		t.Fatalf("expected different demo cache keys to produce different seeds, got %d", different)
	}
}

func TestRunMareldInferencePassesSeedAsQueryParameter(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/runs" {
			t.Fatalf("expected /v1/runs, got %s", r.URL.Path)
		}
		if got := r.URL.Query().Get("seed"); got != "789" {
			t.Fatalf("expected seed query parameter, got %q", got)
		}
		if err := r.ParseMultipartForm(1 << 20); err != nil {
			t.Fatalf("failed to parse multipart request: %v", err)
		}
		var submitted map[string]any
		if err := json.Unmarshal([]byte(r.FormValue("request")), &submitted); err != nil {
			t.Fatalf("failed to unmarshal request field: %v", err)
		}
		if submitted["seed"] != float64(789) {
			t.Fatalf("expected JSON seed field to match query seed, got %+v", submitted["seed"])
		}

		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"run_id":"returned-run","status":"completed","result":{"summary":{"groups":["codfish"]}}}`))
	}))
	defer server.Close()

	inferenceURL, err := url.Parse(server.URL)
	if err != nil {
		t.Fatalf("failed to parse test server URL: %v", err)
	}
	re := &core.RequestEvent{
		Event: router.Event{
			Request: httptest.NewRequest(http.MethodPost, "/api/simulations/sim/run", nil),
		},
	}
	_, status, _, runID, err := runMareldInference(
		re,
		server.Client(),
		inferenceURL,
		map[string]any{"run_id": "run-123", "seed": int64(789)},
		[]byte{1, 2, 3},
		nil,
		nil,
		nil,
	)
	if err != nil {
		t.Fatalf("runMareldInference returned error: %v", err)
	}
	if status != http.StatusOK || runID != "returned-run" {
		t.Fatalf("expected successful inference response, got status %d runID %q", status, runID)
	}
}

func TestLandcoverTextureForInferenceBuildsBinaryWaterLandMask(t *testing.T) {
	src := image.NewNRGBA(image.Rect(0, 0, 3, 1))
	src.SetNRGBA(0, 0, color.NRGBA{R: 65, G: 155, B: 223, A: 255})
	src.SetNRGBA(1, 0, color.NRGBA{R: 57, G: 125, B: 73, A: 255})
	src.SetNRGBA(2, 0, color.NRGBA{R: 1, G: 1, B: 1, A: 255})

	var input bytes.Buffer
	if err := png.Encode(&input, src); err != nil {
		t.Fatalf("failed to encode source image: %v", err)
	}

	converted, err := landcoverTextureForInference(input.Bytes())
	if err != nil {
		t.Fatalf("landcoverTextureForInference returned error: %v", err)
	}

	mask, err := png.Decode(bytes.NewReader(converted))
	if err != nil {
		t.Fatalf("failed to decode converted mask: %v", err)
	}

	expected := []uint8{0, 255, 255}
	for x, want := range expected {
		got := color.GrayModel.Convert(mask.At(x, 0)).(color.Gray).Y
		if got != want {
			t.Fatalf("pixel %d: expected %d, got %d", x, want, got)
		}
	}
}

func TestImpactNoisePNGForInferenceRasterizesAndBlursNoiseActivities(t *testing.T) {
	input := &normalizedSimulationInput{
		TileBBox: "[0,0,10,10]",
		Activities: []normalizedActivityInput{
			{
				Type: "windFarm",
				Area: map[string]any{
					"type": "Polygon",
					"coordinates": []any{
						[]any{
							[]any{2.0, 2.0},
							[]any{8.0, 2.0},
							[]any{8.0, 8.0},
							[]any{2.0, 8.0},
							[]any{2.0, 2.0},
						},
					},
				},
				Parameters: map[string]any{"impact": 5.0},
			},
			{
				Type: "trawlArea",
				Area: map[string]any{
					"type": "Polygon",
					"coordinates": []any{
						[]any{
							[]any{0.0, 0.0},
							[]any{10.0, 0.0},
							[]any{10.0, 10.0},
							[]any{0.0, 10.0},
							[]any{0.0, 0.0},
						},
					},
				},
				Parameters: map[string]any{"impact": 5.0},
			},
			{
				Type: "construction",
				Area: map[string]any{
					"type": "Polygon",
					"coordinates": []any{
						[]any{
							[]any{0.0, 7.0},
							[]any{3.0, 7.0},
							[]any{3.0, 10.0},
							[]any{0.0, 10.0},
							[]any{0.0, 7.0},
						},
					},
				},
				Construction: map[string]any{"intensity": 100.0},
			},
		},
	}

	pngBytes, err := impactNoisePNGForInference(input, 20, 20)
	if err != nil {
		t.Fatalf("impactNoisePNGForInference returned error: %v", err)
	}

	img, err := png.Decode(bytes.NewReader(pngBytes))
	if err != nil {
		t.Fatalf("failed to decode impact noise PNG: %v", err)
	}

	center := color.GrayModel.Convert(img.At(10, 10)).(color.Gray).Y
	constructionCorner := color.GrayModel.Convert(img.At(0, 0)).(color.Gray).Y
	ignoredTrawlCorner := color.GrayModel.Convert(img.At(0, 19)).(color.Gray).Y
	edge := color.GrayModel.Convert(img.At(3, 10)).(color.Gray).Y

	if center <= 180 {
		t.Fatalf("expected wind farm center to be bright after rasterization, got %d", center)
	}
	if constructionCorner <= 120 {
		t.Fatalf("expected construction area to contribute to noise raster, got %d", constructionCorner)
	}
	if ignoredTrawlCorner > 10 {
		t.Fatalf("expected trawl area to be ignored and far corner to stay near black, got %d", ignoredTrawlCorner)
	}
	if edge == 0 || edge >= center {
		t.Fatalf("expected blur edge to be nonzero but dimmer than center, got edge=%d center=%d", edge, center)
	}
}

func TestTrawlMapPNGForInferenceRasterizesOnlyTrawlActivities(t *testing.T) {
	input := &normalizedSimulationInput{
		TileBBox: "[0,0,10,10]",
		Activities: []normalizedActivityInput{
			{
				Type:       "trawlArea",
				Area:       fullTilePolygon(),
				Parameters: map[string]any{"impact": 5.0},
			},
			{
				Type:       "windFarm",
				Area:       fullTilePolygon(),
				Parameters: map[string]any{"impact": 5.0},
			},
		},
	}

	trawlPNG, err := trawlMapPNGForInference(input, 8, 8)
	if err != nil {
		t.Fatalf("trawlMapPNGForInference returned error: %v", err)
	}
	trawlImg, err := png.Decode(bytes.NewReader(trawlPNG))
	if err != nil {
		t.Fatalf("failed to decode trawl map PNG: %v", err)
	}
	if maxGray(trawlImg) != 255 {
		t.Fatalf("expected trawl activity to max out trawl map, got max pixel %d", maxGray(trawlImg))
	}

	input.Activities = input.Activities[1:]
	nonTrawlPNG, err := trawlMapPNGForInference(input, 8, 8)
	if err != nil {
		t.Fatalf("trawlMapPNGForInference returned error for non-trawl input: %v", err)
	}
	nonTrawlImg, err := png.Decode(bytes.NewReader(nonTrawlPNG))
	if err != nil {
		t.Fatalf("failed to decode non-trawl map PNG: %v", err)
	}
	if maxGray(nonTrawlImg) != 0 {
		t.Fatalf("expected non-trawl activities to be ignored, got max pixel %d", maxGray(nonTrawlImg))
	}
}

func TestNoiseRasterScalesSeaLaneToHalfWindFarmImpact(t *testing.T) {
	windInput := &normalizedSimulationInput{
		TileBBox: "[0,0,10,10]",
		Activities: []normalizedActivityInput{
			{
				Type:       "windFarm",
				Area:       fullTilePolygon(),
				Parameters: map[string]any{"impact": 5.0},
			},
		},
	}
	seaLaneInput := &normalizedSimulationInput{
		TileBBox: "[0,0,10,10]",
		Activities: []normalizedActivityInput{
			{
				Type:       "seaLane",
				Area:       fullTilePolygon(),
				Parameters: map[string]any{"impact": 5.0},
			},
		},
	}

	windPNG, err := impactNoisePNGForInference(windInput, 8, 8)
	if err != nil {
		t.Fatalf("impactNoisePNGForInference returned error for wind farm: %v", err)
	}
	windImg, err := png.Decode(bytes.NewReader(windPNG))
	if err != nil {
		t.Fatalf("failed to decode wind farm noise PNG: %v", err)
	}

	seaLanePNG, err := impactNoisePNGForInference(seaLaneInput, 8, 8)
	if err != nil {
		t.Fatalf("impactNoisePNGForInference returned error for sea lane: %v", err)
	}
	seaLaneImg, err := png.Decode(bytes.NewReader(seaLanePNG))
	if err != nil {
		t.Fatalf("failed to decode sea lane noise PNG: %v", err)
	}

	windMax := maxGray(windImg)
	seaLaneMax := maxGray(seaLaneImg)
	if windMax != 255 {
		t.Fatalf("expected max wind farm impact to be 255, got %d", windMax)
	}
	if seaLaneMax < 120 || seaLaneMax > 135 {
		t.Fatalf("expected max sea lane impact to be about half wind farm impact, got %d", seaLaneMax)
	}
}

func TestDisabledSimulationTasksFilterNoiseAndTrawlRasters(t *testing.T) {
	input := &normalizedSimulationInput{
		TileBBox: "[0,0,10,10]",
		Activities: []normalizedActivityInput{
			{
				ID:         "project-task",
				Type:       "trawlArea",
				Area:       fullTilePolygon(),
				Parameters: map[string]any{"impact": 5.0},
			},
			{
				ID:         "null-task",
				Type:       "windFarm",
				Area:       fullTilePolygon(),
				Parameters: map[string]any{"impact": 5.0},
			},
		},
	}

	applyDisabledSimulationTasks(map[string]any{
		"disabledTaskIds": []any{"project-task"},
	}, input)

	trawlPNG, err := trawlMapPNGForInference(input, 8, 8)
	if err != nil {
		t.Fatalf("trawlMapPNGForInference returned error: %v", err)
	}
	trawlImg, err := png.Decode(bytes.NewReader(trawlPNG))
	if err != nil {
		t.Fatalf("failed to decode trawl map PNG: %v", err)
	}
	if maxGray(trawlImg) != 0 {
		t.Fatalf("expected disabled trawl task to be excluded from trawl map, got max pixel %d", maxGray(trawlImg))
	}

	noisePNG, err := impactNoisePNGForInference(input, 8, 8)
	if err != nil {
		t.Fatalf("impactNoisePNGForInference returned error: %v", err)
	}
	noiseImg, err := png.Decode(bytes.NewReader(noisePNG))
	if err != nil {
		t.Fatalf("failed to decode noise impact PNG: %v", err)
	}
	if maxGray(noiseImg) != 255 {
		t.Fatalf("expected enabled wind task to remain in noise map, got max pixel %d", maxGray(noiseImg))
	}
}

func TestCropBBoxUsesTopLeftNormalizedCoordinates(t *testing.T) {
	got := cropBBox([4]float64{10, 50, 14, 54}, 0.25, 0.5, 0.25)
	want := [4]float64{11, 51, 12, 52}
	if got != want {
		t.Fatalf("expected bbox %+v, got %+v", want, got)
	}
}

func TestValidateTileCutoutRequestRejectsOutOfBoundsSelection(t *testing.T) {
	err := validateTileCutoutRequest(tileCutoutRequest{Left: 0.8, Top: 0.1, Size: 0.3})
	if err == nil {
		t.Fatal("expected out-of-bounds crop to be rejected")
	}

	if err := validateTileCutoutRequest(tileCutoutRequest{Left: 0.2, Top: 0.1, Size: 0.3}); err != nil {
		t.Fatalf("expected valid crop to pass, got %v", err)
	}
}

func TestNoiseImpactOverrideControlsNoiseRasterIntensity(t *testing.T) {
	input := &normalizedSimulationInput{
		TileBBox: "[0,0,10,10]",
		Activities: []normalizedActivityInput{
			{
				Type: "windFarm",
				Area: fullTilePolygon(),
			},
			{
				Type: "seaLane",
				Area: fullTilePolygon(),
				Parameters: map[string]any{
					"rotorImpact": 5.0,
				},
			},
			{
				Type:         "construction",
				Area:         fullTilePolygon(),
				Construction: map[string]any{"intensity": 100.0},
			},
		},
	}

	applySimulationActivityImpactOverrides(map[string]any{
		"noiseImpact": 0.0,
		"demoActivityImpacts": map[string]any{
			"seaLane": 5.0,
		},
	}, input)

	blackPNG, err := impactNoisePNGForInference(input, 8, 8)
	if err != nil {
		t.Fatalf("impactNoisePNGForInference returned error for black raster: %v", err)
	}
	blackImg, err := png.Decode(bytes.NewReader(blackPNG))
	if err != nil {
		t.Fatalf("failed to decode black impact noise PNG: %v", err)
	}
	if maxGray(blackImg) != 0 {
		t.Fatalf("expected noiseImpact=0 to produce a black raster, got max pixel %d", maxGray(blackImg))
	}

	applySimulationActivityImpactOverrides(map[string]any{
		"noiseImpact": 5.0,
	}, input)

	whitePNG, err := impactNoisePNGForInference(input, 8, 8)
	if err != nil {
		t.Fatalf("impactNoisePNGForInference returned error for white raster: %v", err)
	}
	whiteImg, err := png.Decode(bytes.NewReader(whitePNG))
	if err != nil {
		t.Fatalf("failed to decode white impact noise PNG: %v", err)
	}
	if maxGray(whiteImg) != 255 {
		t.Fatalf("expected noiseImpact=5 to max out the raster, got max pixel %d", maxGray(whiteImg))
	}
	if rotorImpact, _ := numberFromMap(input.Activities[1].Parameters, "rotorImpact"); rotorImpact != 5 {
		t.Fatalf("expected rotorImpact parameter to be preserved, got %+v", input.Activities[1].Parameters)
	}
}

func fullTilePolygon() map[string]any {
	return map[string]any{
		"type": "Polygon",
		"coordinates": []any{
			[]any{
				[]any{0.0, 0.0},
				[]any{10.0, 0.0},
				[]any{10.0, 10.0},
				[]any{0.0, 10.0},
				[]any{0.0, 0.0},
			},
		},
	}
}

func maxGray(img image.Image) uint8 {
	var maxValue uint8
	bounds := img.Bounds()
	for y := bounds.Min.Y; y < bounds.Max.Y; y++ {
		for x := bounds.Min.X; x < bounds.Max.X; x++ {
			value := color.GrayModel.Convert(img.At(x, y)).(color.Gray).Y
			if value > maxValue {
				maxValue = value
			}
		}
	}
	return maxValue
}

func TestInferenceResultBodyForUIUnwrapsEnvelope(t *testing.T) {
	body := []byte(`{
		"run_id": "run-123",
		"status": "completed",
		"result": {
			"dtype": "float32",
			"summary": {"groups": ["codfish"]},
			"biomass_b64": "AAAA"
		}
	}`)

	uiBody, runID, err := inferenceResultBodyForUI(body, "fallback-run")
	if err != nil {
		t.Fatalf("inferenceResultBodyForUI returned error: %v", err)
	}
	if runID != "run-123" {
		t.Fatalf("expected run ID from envelope, got %q", runID)
	}

	var result map[string]any
	if err := json.Unmarshal(uiBody, &result); err != nil {
		t.Fatalf("failed to unmarshal UI body: %v", err)
	}
	if result["simulation_id"] != "run-123" {
		t.Fatalf("expected simulation_id to be injected, got %+v", result)
	}
	if _, ok := result["biomass_summary"]; !ok {
		t.Fatalf("expected summary to map to biomass_summary, got %+v", result)
	}
	if _, ok := result["summary"]; ok {
		t.Fatalf("expected raw summary field to be removed, got %+v", result)
	}
}
