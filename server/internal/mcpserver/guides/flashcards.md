# Flashcard sets

A set holds cards. fetch shows them as JSON: each card's `id`, `front`, `back`, and each face's visual when it shows one: `image` and `backImage` (pictures, by asset id), `film` and `backFilm` (films, by file id).

## Writing cards

save_flashcards creates a set (workspace_id and title) with its cards, or, with set_id, replaces each card whose id is one of the set's and adds the rest at the end. edit_document's remove_card removes one, naming its id and its front as expected_front. A front holds at most {{.CardFront}} characters, a back {{.CardBack}}. A set holds at most {{.CardCount}} cards.

A set embedded in a note (fetch of the note shows `embedded flashcards id=...`) is changed the same way, by that id.

## Images

For an interactive molecule, upload a picture with `model3d: true` and place its asset ID like an image. See get_guide uploads for the Open 3D format.

Each face of a card may show one image under its text: `image` on the front, `backImage` on the back.

1. A new set can name no images: create it first.
2. create_upload_link with the set's id as material_id, then run its curl line; the PUT answers the asset's id. The image is PNG, JPEG, GIF or WebP, at most 2 MiB and {{.ImageSide}} px on each side.
3. save_flashcards with set_id, giving the card `image` or `backImage`: the asset id. On a replaced card, null removes that face's image, and leaving it out keeps it. An image no card uses is set aside by the set's next save once it is a minute old, and deleted a day later; naming it before then brings it back.

To link a Manim film, use `film` or `backFilm` with the uploaded file ID, including on a new set. Omission preserves it, null clears it. Clear an existing image or film with null when switching kinds. See get_guide films for the open-source exporter.

view_pages with asset_ids shows a card's image; download_file with asset_id gets the original.
