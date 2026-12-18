import { useNavigate, useRouter, useRouterState } from '@tanstack/react-router';
import { useNotificationPrefs, useSetNotificationPrefs } from '@/api/hooks';
import { useAccountBlockingCode } from '@/components/app/AccountBlockedScreen';
import { PageFrameSection } from '@/components/app/PageFrameSection';
import { SettingsDialog } from '@/components/app/SettingsDialog';
import type { SettingsNavTab } from '@/components/app/SettingsNav';
import { STYLE_LABELS, StyleChooser } from '@/components/app/StyleChooser';
import { SettingGroup, SettingRow, TabHeader } from '@/components/app/tabPanel';
import { useIsPhone } from '@/components/ui/Dialog';
import { Switch } from '@/components/ui/Switch';
import { SegmentedControl } from '@/components/ui/TwoWaySwitch';
import { ConnectedAppsTab } from '@/features/mcp/ConnectedAppsTab';
import { AccountTab } from '@/features/settings/AccountTab';
import { ChatSection } from '@/features/settings/ChatSection';
import { EditorSection } from '@/features/settings/EditorSection';
import { LanguageRow } from '@/features/settings/LanguageRow';
import { StudyPreferencesSection } from '@/features/settings/StudyPreferencesSection';
import { m } from '@/i18n';
import { settingsLink } from '@/lib/accountSettings';
import { parseSettingsSearch, type SettingsTab } from '@/lib/tabSearch';
import { STYLES, THEMES, useTheme } from '@/theme/theme';

function CustomizationsTab() {
  const { radius, theme, setRadius, setTheme } = useTheme();
  return (
    <>
      <TabHeader title={m.settings_tab_customizations()} />
      <div className="flex flex-col flat:gap-3 gap-5">
        <SettingGroup>
          <LanguageRow />
          <SettingRow hint={m.settings_style_hint()} title={m.settings_style()}>
            <StyleChooser />
          </SettingRow>
          <SettingRow
            hint={m.settings_corners_hint()}
            title={m.settings_corners()}
          >
            <SegmentedControl
              label={m.settings_corners()}
              onChange={(v) => setRadius(v)}
              options={[
                { label: m.radius_normal(), value: 'normal' },
                { label: m.radius_pill(), value: 'pill' },
              ]}
              value={radius}
            />
          </SettingRow>
          <SettingRow hint={m.settings_mode_hint()} title={m.settings_mode()}>
            <SegmentedControl
              label={m.settings_mode()}
              onChange={(v) => setTheme(v)}
              options={THEMES.map((t) => ({
                label:
                  t.value === 'latte'
                    ? m.mode_light()
                    : t.value === 'mocha'
                      ? m.mode_dark()
                      : t.label,
                value: t.value,
              }))}
              value={theme}
            />
          </SettingRow>
        </SettingGroup>
        <SettingGroup>
          <div
            className="flex flex-col gap-5 flat:py-2.5"
            data-slot="setting-row"
          >
            <PageFrameSection />
          </div>
        </SettingGroup>
      </div>
    </>
  );
}

function ChatEditorTab() {
  return (
    <>
      <TabHeader title={m.settings_tab_editor()} />
      <div className="flex flex-col flat:gap-3 gap-5">
        <ChatSection />
        <EditorSection />
      </div>
    </>
  );
}

const NOTIFICATION_ROWS: {
  field: 'emailWorkspaceInvite' | 'emailBilling';
  title: () => string;
  hint: () => string;
}[] = [
  {
    field: 'emailWorkspaceInvite',
    hint: m.settings_email_workspace_invite_hint,
    title: m.settings_email_workspace_invite,
  },
  {
    field: 'emailBilling',
    hint: m.settings_email_billing_hint,
    title: m.settings_email_billing,
  },
];

function NotificationsTab() {
  const { data: prefs, isSuccess } = useNotificationPrefs();
  const { mutate: setPrefs } = useSetNotificationPrefs();
  return (
    <>
      <TabHeader title={m.settings_tab_notifications()} />
      <div className="flex flex-col flat:gap-3 gap-5">
        <SettingGroup>
          {NOTIFICATION_ROWS.map((row) => (
            <SettingRow hint={row.hint()} key={row.field} title={row.title()}>
              <Switch
                aria-label={row.title()}
                checked={prefs?.[row.field] ?? false}
                disabled={!isSuccess}
                onCheckedChange={(checked) => {
                  if (!prefs) return;
                  setPrefs({ ...prefs, [row.field]: checked });
                }}
              />
            </SettingRow>
          ))}
        </SettingGroup>
      </div>
    </>
  );
}

/** The tabs with what each holds, for settings search. */
function settingsTabs(): SettingsNavTab<SettingsTab>[] {
  return [
    {
      icon: 'profile',
      label: m.settings_tab_account(),
      terms: [
        m.settings_avatar(),
        m.onboarding_name(),
        m.settings_email(),
        m.settings_danger_zone_title(),
      ],
      value: 'account',
    },
    {
      icon: 'palette',
      label: m.settings_tab_customizations(),
      terms: [
        m.settings_language(),
        m.settings_theme(),
        m.settings_style(),
        ...STYLES.map((s) => STYLE_LABELS[s.value]()),
        m.page_frame_title(),
        m.page_frame_colours(),
        m.page_frame_frosted(),
        m.settings_corners(),
        m.settings_mode(),
      ],
      value: 'customizations',
    },
    {
      icon: 'message',
      label: m.settings_tab_editor(),
      terms: [
        m.settings_chat_title(),
        m.settings_chat_steps(),
        m.settings_chat_send_key(),
        m.settings_editor_title(),
        m.settings_show_others(),
        m.settings_llm_note_ai(),
      ],
      value: 'editor',
    },
    {
      icon: 'book',
      label: m.settings_tab_study(),
      terms: [
        m.study_pref_review_title(),
        m.study_prefs_title(),
        m.study_pref_checks(),
      ],
      value: 'study',
    },
    {
      icon: 'bell',
      label: m.settings_tab_notifications(),
      terms: NOTIFICATION_ROWS.map((row) => row.title()),
      value: 'notifications',
    },
    {
      icon: 'link',
      label: m.settings_tab_connected_apps(),
      terms: [m.mcp_revoke(), m.mcp_reconnect()],
      value: 'connected-apps',
    },
  ];
}

export default function Settings() {
  const navigate = useNavigate();
  const router = useRouter();
  const { search, state } = useRouterState({ select: (s) => s.location });
  const overlay = state.accountSettings;
  const { q, tab: picked } = overlay ?? parseSettingsSearch(search);
  const phone = useIsPhone();
  const blocked = useAccountBlockingCode();
  if (blocked) return null;

  const change = (tab?: SettingsTab, query?: string, push = false) => {
    const fromList = push || (!!tab && !!state.settingsFromList);
    if (overlay) {
      void navigate({ ...settingsLink(tab, query, fromList), replace: !push });
    } else {
      void navigate({
        replace: !push,
        search: { q: query, tab },
        state: { settingsFromList: fromList },
        to: '/settings',
      });
    }
  };
  const back = () => {
    if (state.settingsFromList) router.history.back();
    else change(undefined, q);
  };
  const close = () => {
    if (overlay) router.history.go(state.settingsFromList ? -2 : -1);
    else void navigate({ replace: true, to: '/' });
  };
  return (
    <SettingsDialog
      closeOnNavigate={false}
      contentClassName="max-sm:[&_[data-slot=tab-header]]:hidden"
      first="account"
      onBack={back}
      onChange={(tab) => change(tab, q, phone)}
      onClose={close}
      onQueryChange={(query) => change(picked, query || undefined)}
      open
      picked={picked}
      query={q}
      tabs={settingsTabs()}
      tall
      title={m.profile_menu_settings()}
    >
      {picked === 'customizations' ? (
        <CustomizationsTab />
      ) : picked === 'study' ? (
        <StudyPreferencesSection />
      ) : picked === 'notifications' ? (
        <NotificationsTab />
      ) : picked === 'editor' ? (
        <ChatEditorTab />
      ) : picked === 'connected-apps' ? (
        <ConnectedAppsTab />
      ) : (
        <AccountTab />
      )}
    </SettingsDialog>
  );
}
