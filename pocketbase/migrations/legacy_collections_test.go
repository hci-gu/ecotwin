package migrations

import (
	"encoding/json"
	"testing"
)

func TestNormalizeLegacyCollectionsJSONFlattensRelationOptions(t *testing.T) {
	raw, err := normalizeLegacyCollectionsJSON([]byte(`[
		{
			"id": "tiles",
			"name": "tiles",
			"type": "base",
			"fields": [
				{
					"id": "tile_heightmap",
					"name": "heightmap",
					"type": "relation",
					"options": {
						"collectionId": "heightmaps",
						"cascadeDelete": true,
						"minSelect": null,
						"maxSelect": 1,
						"displayFields": null
					}
				}
			]
		}
	]`))
	if err != nil {
		t.Fatalf("normalizeLegacyCollectionsJSON returned error: %v", err)
	}

	var collections []map[string]any
	if err := json.Unmarshal(raw, &collections); err != nil {
		t.Fatalf("normalized JSON did not unmarshal: %v", err)
	}

	fields := collections[0]["fields"].([]any)
	field := fields[0].(map[string]any)
	if field["collectionId"] != "heightmaps" {
		t.Fatalf("expected collectionId to be flattened, got %+v", field)
	}
	if _, ok := field["options"]; ok {
		t.Fatalf("expected legacy options to be removed, got %+v", field)
	}
	if _, ok := field["displayFields"]; ok {
		t.Fatalf("expected legacy displayFields to be removed, got %+v", field)
	}
	if field["minSelect"] != float64(0) {
		t.Fatalf("expected null minSelect to become 0, got %+v", field["minSelect"])
	}
}
