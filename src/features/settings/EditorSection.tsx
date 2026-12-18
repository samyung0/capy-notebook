import { useMe, useSetNoteAI } from '@/api/hooks';
import { SettingGroup, SettingRow } from '@/components/app/tabPanel';
import { Switch } from '@/components/ui/Switch';
import { useNoteEditorPrefs } from '@/features/notes/noteEditorPrefs';
import { m } from '@/i18n';

/** Cursor visibility is local to this device. Note AI follows the account. */
export function EditorSection() {
  const { data: me } = useMe();
  const { mutate: setNoteAI } = useSetNoteAI();
  const showOthers = useNoteEditorPrefs((state) => state.showOthers);
  const setShowOthers = useNoteEditorPrefs((state) => state.setShowOthers);
  return (
    <SettingGroup title={m.settings_editor_title()}>
      <SettingRow
        hint={m.settings_show_others_hint()}
        title={m.settings_show_others()}
      >
        <Switch
          aria-label={m.settings_show_others()}
          checked={showOthers}
          onCheckedChange={setShowOthers}
        />
      </SettingRow>
      <SettingRow
        hint={m.settings_llm_note_ai_hint()}
        title={m.settings_llm_note_ai()}
      >
        <Switch
          aria-label={m.settings_llm_note_ai()}
          checked={me?.noteAiEnabled ?? false}
          disabled={!me}
          onCheckedChange={(enabled) => setNoteAI(enabled)}
        />
      </SettingRow>
    </SettingGroup>
  );
}
