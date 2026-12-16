package migrations

import (
	"encoding/json"
	"math"

	"github.com/pocketbase/pocketbase/core"
)

func normalizeLegacyCollectionsJSON(raw []byte) ([]byte, error) {
	var collections []map[string]any
	if err := json.Unmarshal(raw, &collections); err != nil {
		return nil, err
	}

	// Legacy PocketBase collection exports use:
	// - field "options" objects instead of flattened field settings
	// - "schema" instead of "fields" in some exports
	// - nulls for some numeric settings
	//
	// Normalize them to the current core.Collection JSON shape.
	for _, c := range collections {
		normalizeLegacyCollection(c)
	}

	return json.Marshal(collections)
}

func normalizeLegacyCollectionJSON(raw []byte) ([]byte, error) {
	var collection map[string]any
	if err := json.Unmarshal(raw, &collection); err != nil {
		return nil, err
	}

	normalizeLegacyCollection(collection)

	return json.Marshal(collection)
}

func addLegacyField(fields *core.FieldsList, raw []byte) error {
	normalized, err := normalizeLegacyFieldJSON(raw)
	if err != nil {
		return err
	}

	return fields.AddMarshaledJSON(normalized)
}

func addLegacyFieldAt(fields *core.FieldsList, pos int, raw []byte) error {
	normalized, err := normalizeLegacyFieldJSON(raw)
	if err != nil {
		return err
	}

	return fields.AddMarshaledJSONAt(pos, normalized)
}

func normalizeLegacyFieldJSON(raw []byte) ([]byte, error) {
	var field map[string]any
	if err := json.Unmarshal(raw, &field); err != nil {
		return nil, err
	}

	return json.Marshal(normalizeLegacyField(field))
}

func normalizeLegacyCollection(c map[string]any) {
	if t, _ := c["type"].(string); t == core.CollectionTypeAuth {
		// The legacy auth collection export options/indexes don't match the newer schema
		// (eg. username identityFields unique index requirements), so preserve whatever is
		// already configured in the target database.
		delete(c, "options")
		delete(c, "indexes")
	}

	rawFields, ok := c["fields"]
	if !ok {
		rawFields, ok = c["schema"]
	}
	if !ok {
		return
	}

	fieldList, ok := rawFields.([]any)
	if !ok {
		return
	}

	fields := make([]any, 0, len(fieldList))
	for _, rf := range fieldList {
		f, ok := rf.(map[string]any)
		if !ok {
			continue
		}
		fields = append(fields, normalizeLegacyField(f))
	}

	c["fields"] = fields
	delete(c, "schema")

	if t, _ := c["type"].(string); t != core.CollectionTypeView {
		c["fields"] = ensureStandardRecordDateFields(fields)
	}
}

func normalizeLegacyField(legacy map[string]any) map[string]any {
	out := map[string]any{}

	// copy everything except "options" (handled below) and legacy-only flags
	for k, v := range legacy {
		switch k {
		case "options", "unique":
			continue
		default:
			out[k] = v
		}
	}

	// merge legacy options into the root (new field JSON shape)
	if opt, ok := legacy["options"].(map[string]any); ok && opt != nil {
		for k, v := range opt {
			// don't override explicitly set root keys
			if _, exists := out[k]; exists {
				continue
			}
			out[k] = v
		}
	}

	fieldType, _ := out["type"].(string)

	switch fieldType {
	case "text":
		// legacy: min/max could be null (new: int)
		if out["min"] == nil {
			out["min"] = 0
		}
		if out["max"] == nil {
			out["max"] = 0
		}

	case "number":
		// legacy: noDecimal (new: onlyInt)
		if v, ok := out["noDecimal"]; ok {
			out["onlyInt"] = v
			delete(out, "noDecimal")
		}

	case "relation":
		// legacy: minSelect/maxSelect could be null (new: int)
		if out["minSelect"] == nil {
			out["minSelect"] = 0
		}

		// legacy: null maxSelect meant "multiple (no max)".
		// PocketBase internally represents it as max int.
		if out["maxSelect"] == nil {
			out["maxSelect"] = math.MaxInt32
		}

		// legacy-only
		delete(out, "displayFields")

	case "file":
		// legacy: maxSelect/maxSize could be missing/null (new: int/int64)
		if out["maxSelect"] == nil {
			out["maxSelect"] = 1
		}

	case "select":
		// legacy: maxSelect could be missing/null (new: int)
		if out["maxSelect"] == nil {
			out["maxSelect"] = 1
		}
	}

	return out
}

func ensureStandardRecordDateFields(fields []any) []any {
	hasCreated := false
	hasUpdated := false
	for _, rawField := range fields {
		field, ok := rawField.(map[string]any)
		if !ok {
			continue
		}

		switch field["name"] {
		case "created":
			hasCreated = true
		case "updated":
			hasUpdated = true
		}
	}

	if !hasCreated {
		fields = append(fields, map[string]any{
			"hidden":      false,
			"id":          "autodate2990389176",
			"name":        "created",
			"onCreate":    true,
			"onUpdate":    false,
			"presentable": false,
			"system":      true,
			"type":        "autodate",
		})
	}

	if !hasUpdated {
		fields = append(fields, map[string]any{
			"hidden":      false,
			"id":          "autodate3332085495",
			"name":        "updated",
			"onCreate":    true,
			"onUpdate":    true,
			"presentable": false,
			"system":      true,
			"type":        "autodate",
		})
	}

	return fields
}
