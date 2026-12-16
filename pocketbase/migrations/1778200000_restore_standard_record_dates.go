package migrations

import (
	"github.com/pocketbase/pocketbase/core"
	m "github.com/pocketbase/pocketbase/migrations"
)

func init() {
	m.Register(func(app core.App) error {
		collections, err := app.FindAllCollections()
		if err != nil {
			return err
		}

		for _, collection := range collections {
			if collection.Type == core.CollectionTypeView {
				continue
			}

			changed := false
			if collection.Fields.GetByName("created") == nil {
				if err := collection.Fields.AddMarshaledJSON([]byte(`{
					"hidden": false,
					"id": "autodate2990389176",
					"name": "created",
					"onCreate": true,
					"onUpdate": false,
					"presentable": false,
					"system": true,
					"type": "autodate"
				}`)); err != nil {
					return err
				}
				changed = true
			}

			if collection.Fields.GetByName("updated") == nil {
				if err := collection.Fields.AddMarshaledJSON([]byte(`{
					"hidden": false,
					"id": "autodate3332085495",
					"name": "updated",
					"onCreate": true,
					"onUpdate": true,
					"presentable": false,
					"system": true,
					"type": "autodate"
				}`)); err != nil {
					return err
				}
				changed = true
			}

			if changed {
				if err := app.Save(collection); err != nil {
					return err
				}
			}
		}

		return nil
	}, func(app core.App) error {
		return nil
	})
}
