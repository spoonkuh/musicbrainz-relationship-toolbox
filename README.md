# MusicBrainz: Relationship Toolbox

This userscript adds a panel above the MusicBrainz release relationship editor to copy relationships across recordings or works and edit matching relationships in bulk. It runs on `musicbrainz.org/release/*/edit-relationships` and subdomains such as the beta and test servers. Actions only stage changes in the editor, so you still review and submit your edits as usual.

## Features

- Copy relationships from one recording or work onto all other recordings or works, or only the selected ones, skipping duplicates and self-links.
- Leave recording-to-work links unchecked by default when copying from a recording, and ignore linked recordings when copying from a work.
- Optionally clone pending removals so relationships marked for removal on the source are also removed from matching targets.
- Bulk edit relationships across all or selected recordings or works, narrowing by relationship type, attribute (such as an instrument or vocal), or one related entity, with existing credits shown in the dropdown labels.
- Remove matching relationships, change their type or attribute, set a credited artist, set a credited instrument or vocal, or set a task (submitting an empty text field clears the credit or task).
- Undo up to the last 50 panel actions.

## Install

Install a userscript manager such as Tampermonkey or Violentmonkey in your browser, then install `mb-relationship-toolbox.user.js` by opening the [raw script](https://raw.githubusercontent.com/spoonkuh/musicbrainz-relationship-toolbox/master/mb-relationship-toolbox.user.js).

## Usage

### Clone relationships

1. Select a single recording or work in the editor below the panel and click "Set as source".
2. Open "Choose relationships to copy" to pick which relationships to include. Recording-to-work links start unchecked.
3. Check "Also clone removals" if you marked relationships for removal on the source and want matching ones removed from the targets.
4. Click "Paste on all other recordings" (or works), or select target rows first and click "Paste only on other selected recordings" (or works).

![Cloner panel with a source recording set and the paste buttons](screenshots/01.png)

### Bulk edit

1. Open "Bulk edit relationships" in the panel.
2. Choose "Recordings" or "Works", then pick the relationship to match in the "change" dropdown. For example, if two guitarists are both credited with electric guitar, the dropdown shows an "(all)" option alongside a separate entry for each guitarist with any existing credits in parentheses, so you can change one player's credits or relationships without touching the other's.
3. Pick an action in the "to" dropdown: remove the relationship, change its type or instrument/vocal attribute, or set a credit or task. For credits and tasks, type the new value in the text field or leave it blank to clear it.
4. Click "Apply to all" or "Apply to selected".

![Bulk edit dropdown listing each artist per instrument, with existing credits](screenshots/02.png)

![Result of setting a credited artist for one guitarist, with the undo button](screenshots/03.png)

### Undo

Click the "Undo" button in the panel to reverse the last paste or bulk edit. The panel stores up to 50 actions. Undo skips relationships that are no longer in the editor, and removals you already reversed by hand. The skipped count appears in the status message.

## Notes and limitations

- The script only acts on mediums that are currently loaded in the editor. "Paste on all other ..." and "Apply to all ..." stay disabled until all mediums are loaded, though you can still apply changes to selected rows.

## License

MIT, see [LICENSE](LICENSE). The collapse icons are from [lucide.dev](https://lucide.dev) (ISC license).
