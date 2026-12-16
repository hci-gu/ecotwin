package migrations

import (
	_ "embed"

	"github.com/pocketbase/pocketbase/core"
	m "github.com/pocketbase/pocketbase/migrations"
)

//go:embed prod_collections.json
var prodCollectionsJSON []byte

func init() {
	m.Register(func(app core.App) error {
		raw, err := normalizeLegacyCollectionsJSON(prodCollectionsJSON)
		if err != nil {
			return err
		}

		// Don't delete missing collections/fields to avoid accidental data loss.
		return app.ImportCollectionsByMarshaledJSON(raw, false)
	}, func(app core.App) error {
		return nil
	})
}
