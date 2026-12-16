package migrations

import (
	"encoding/json"

	"github.com/pocketbase/pocketbase/core"
	m "github.com/pocketbase/pocketbase/migrations"
)

func init() {
	m.Register(func(app core.App) error {
		jsonData := `{
			"id": "e8mjtte6qsg23nj",
			"created": "2024-11-21 15:12:03.223Z",
			"updated": "2024-11-21 15:12:03.223Z",
			"name": "oceanData",
			"type": "base",
			"system": false,
			"fields": [
				{
					"system": false,
					"id": "1uaksmyy",
					"name": "surface_elevation",
					"type": "file",
					"required": false,
					"presentable": false,
					"unique": false,
					"options": {
						"mimeTypes": [],
						"thumbs": [],
						"maxSelect": 1,
						"maxSize": 5242880,
						"protected": false
					}
				},
				{
					"system": false,
					"id": "ikh1eyv4",
					"name": "water_temperature",
					"type": "file",
					"required": false,
					"presentable": false,
					"unique": false,
					"options": {
						"mimeTypes": [],
						"thumbs": [],
						"maxSelect": 1,
						"maxSize": 5242880,
						"protected": false
					}
				},
				{
					"system": false,
					"id": "3fpwaytc",
					"name": "water_velocity",
					"type": "file",
					"required": false,
					"presentable": false,
					"unique": false,
					"options": {
						"mimeTypes": [],
						"thumbs": [],
						"maxSelect": 1,
						"maxSize": 5242880,
						"protected": false
					}
				}
			],
			"indexes": [],
			"listRule": null,
			"viewRule": null,
			"createRule": null,
			"updateRule": null,
			"deleteRule": null,
			"options": {}
		}`

		raw, err := normalizeLegacyCollectionJSON([]byte(jsonData))
		if err != nil {
			return err
		}

		collection := &core.Collection{}
		if err := json.Unmarshal(raw, &collection); err != nil {
			return err
		}

		return app.Save(collection)
	}, func(app core.App) error {
		collection, err := app.FindCollectionByNameOrId("e8mjtte6qsg23nj")
		if err != nil {
			return err
		}

		return app.Delete(collection)
	})
}
