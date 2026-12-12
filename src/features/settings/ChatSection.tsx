import { useMe, useSetChatPrefs } from '@/api/hooks';
import type { ChatSendKey, ChatSteps } from '@/api/types';
import { SettingGroup, SettingRow } from '@/components/app/tabPanel';
import { SegmentedControl } from '@/components/ui/TwoWaySwitch';
import { m } from '@/i18n';

const STEPS: { label: () => string; value: ChatSteps }[] = [
  { label: m.settings_chat_steps_normal, value: 'normal' },
  { label: m.settings_chat_steps_verbose, value: 'verbose' },
];

const SEND_KEYS: { label: () => string; value: ChatSendKey }[] = [
  { label: m.settings_chat_send_key_enter, value: 'enter' },
  { label: m.settings_chat_send_key_shift_enter, value: 'shift_enter' },
];

/** Settings → Customizations → Chat: how many steps the chat shows while it
 * works and which key sends a message. Both are saved with the account. */
export function ChatSection() {
  const { data: me } = useMe();
  const { mutate: setChatPrefs } = useSetChatPrefs();
  return (
    <SettingGroup title={m.settings_chat_title()}>
      <SettingRow
        hint={m.settings_chat_steps_hint()}
        title={m.settings_chat_steps()}
      >
        <SegmentedControl
          disabled={!me}
          label={m.settings_chat_steps()}
          onChange={(steps) => setChatPrefs({ steps })}
          options={STEPS.map((c) => ({ label: c.label(), value: c.value }))}
          value={me?.chatSteps ?? 'verbose'}
        />
      </SettingRow>
      <SettingRow
        hint={m.settings_chat_send_key_hint()}
        title={m.settings_chat_send_key()}
      >
        <SegmentedControl
          disabled={!me}
          label={m.settings_chat_send_key()}
          onChange={(sendKey) => setChatPrefs({ sendKey })}
          options={SEND_KEYS.map((c) => ({
            label: c.label(),
            value: c.value,
          }))}
          value={me?.chatSendKey ?? 'enter'}
        />
      </SettingRow>
    </SettingGroup>
  );
}
