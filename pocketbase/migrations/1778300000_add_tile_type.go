package migrations

import (
	"github.com/pocketbase/pocketbase/core"
	m "github.com/pocketbase/pocketbase/migrations"
)

func init() {
	m.Register(func(app core.App) error {
		tiles, err := app.FindCollectionByNameOrId("ewi0x38j6dujau8")
		if err != nil {
			return err
		}

		if tiles.Fields.GetByName("type") == nil {
			if err := addLegacyField(&tiles.Fields, []byte(`{
				"system": false,
				"id": "tiletype01",
				"name": "type",
				"type": "select",
				"required": false,
				"presentable": false,
				"maxSelect": 1,
				"values": [
					"standard",
					"custom"
				]
			}`)); err != nil {
				return err
			}
		}

		return app.Save(tiles)
	}, func(app core.App) error {
		tiles, err := app.FindCollectionByNameOrId("ewi0x38j6dujau8")
		if err != nil {
			return err
		}

		tiles.Fields.RemoveById("tiletype01")
		return app.Save(tiles)
	})
}
