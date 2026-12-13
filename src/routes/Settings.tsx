import { useNavigate, useSearch } from '@tanstack/react-router';
import {
  useMe,
  useNotificationPrefs,
  useSetModelPrefs,
  useSetNotificationPrefs,
} from '@/api/hooks';
import { PageHeader, PagePanel } from '@/components/app/layout';
import { PageFrameSection } from '@/components/app/PageFrameSection';
import { SettingsNav, type SettingsNavTab } from '@/components/app/SettingsNav';
import { STYLE_LABELS, StyleChooser } from '@/components/app/StyleChooser';
import {
  SettingGroup,
  SettingRow,
  TabContent,
  TabHeader,
} from '@/components/app/tabPanel';
import { useIsPhone } from '@/components/ui/Dialog';
import { IconButton } from '@/components/ui/IconButton';
import { Switch } from '@/components/ui/Switch';
import { Tabs } from '@/components/ui/Tabs';
import { SegmentedControl } from '@/components/ui/TwoWaySwitch';
import { ConnectedAppsTab } from '@/features/mcp/ConnectedAppsTab';
import { AccountTab } from '@/features/settings/AccountTab';
import { ChatSection } from '@/features/settings/ChatSection';
import { EditorSection } from '@/features/settings/EditorSection';
import { LanguageRow } from '@/features/settings/LanguageRow';
import { ModelPicker } from '@/features/settings/ModelPicker';
import { StudyPreferencesSection } from '@/features/settings/StudyPreferencesSection';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import type { SettingsTab } from '@/lib/tabSearch';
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

function LlmTab() {
  const { data: me } = useMe();
  const { mutate: setPrefs } = useSetModelPrefs();
  return (
    <>
      <TabHeader title={m.settings_tab_llm()} />
      <div className="flex flex-col flat:gap-3 gap-5">
        <SettingGroup>
          <SettingRow
            hint={m.settings_llm_chat_hint()}
            title={m.settings_llm_chat()}
          >
            <ModelPicker slot="chat" />
          </SettingRow>
          <SettingRow
            hint={m.settings_llm_note_ai_hint()}
            title={m.settings_llm_note_ai()}
          >
            <Switch
              aria-label={m.settings_llm_note_ai()}
              checked={me?.noteAiEnabled ?? false}
              disabled={!me}
              onCheckedChange={(noteAiEnabled) => setPrefs({ noteAiEnabled })}
            />
          </SettingRow>
        </SettingGroup>
      </div>
    </>
  );
}

/** The tabs with what each holds, for the phone list's search. */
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
        m.settings_chat_title(),
        m.settings_chat_steps(),
        m.settings_chat_send_key(),
        m.settings_editor_title(),
        m.settings_show_others(),
      ],
      value: 'customizations',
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
      icon: 'ai',
      label: m.settings_tab_llm(),
      terms: [m.settings_llm_chat(), m.settings_llm_note_ai()],
      value: 'llm',
    },
    {
      icon: 'link',
      label: m.settings_tab_connected_apps(),
      terms: [m.mcp_revoke(), m.mcp_reconnect()],
      value: 'connected-apps',
    },
  ];
}

/** Top tabs from sm. Phones open on the tab list with its search, and each tab
 * is a page with an arrow back; the browser's Back also returns to the list. */
export default function Settings() {
  const navigate = useNavigate();
  const { q, tab: picked } = useSearch({ from: '/auth-shell/settings' });
  const phone = useIsPhone();
  const tab = picked ?? 'account';
  const tabs = settingsTabs();
  const openTab = (value: SettingsTab | undefined) =>
    navigate({
      replace: !(phone && value),
      search: { q, tab: value },
      to: '/settings',
    });

  if (phone && !picked)
    return (
      <PagePanel header={<PageHeader title={m.profile_menu_settings()} />}>
        <TabContent narrow>
          <SettingsNav
            label={m.profile_menu_settings()}
            onChange={(value) => void openTab(value)}
            onQueryChange={(query) =>
              void navigate({
                replace: true,
                search: { q: query || undefined },
                to: '/settings',
              })
            }
            query={q}
            tabs={tabs}
            value=""
          />
        </TabContent>
      </PagePanel>
    );

  return (
    <PagePanel
      header={
        <PageHeader
          className={cn(phone && '-mt-1.5 pt-0')}
          title={
            phone ? (
              <div className="flex items-center gap-1">
                <IconButton
                  className="-ml-2.5"
                  icon="navigationBack"
                  onClick={() => void openTab(undefined)}
                  size="sm"
                  variant="ghost-hover"
                >
                  <span className="sr-only">{m.action_back()}</span>
                </IconButton>
                <h1 className="t-large-card-title text-lg leading-tight">
                  {tabs.find((item) => item.value === tab)?.label}
                </h1>
              </div>
            ) : (
              m.profile_menu_settings()
            )
          }
        />
      }
    >
      {!phone && (
        <Tabs
          className="page-tabs-px"
          onChange={(value) => void openTab(value as SettingsTab)}
          tabs={tabs}
          value={tab}
        />
      )}
      <TabContent narrow>
        {/* A phone's header already names the tab, as a dialog's title does. */}
        <div className="max-sm:-mt-4 max-sm:[&_[data-slot=tab-header]]:hidden">
          {tab === 'customizations' ? (
            <CustomizationsTab />
          ) : tab === 'study' ? (
            <StudyPreferencesSection />
          ) : tab === 'notifications' ? (
            <NotificationsTab />
          ) : tab === 'llm' ? (
            <LlmTab />
          ) : tab === 'connected-apps' ? (
            <ConnectedAppsTab />
          ) : (
            <AccountTab />
          )}
        </div>
      </TabContent>
    </PagePanel>
  );
}
