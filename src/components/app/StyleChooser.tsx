import { SegmentedControl } from '@/components/ui/TwoWaySwitch';
import { m } from '@/i18n';
import { STYLES, type Style, useTheme } from '@/theme/theme';

/** Each style's name, in the picker and in Settings search. */
export const STYLE_LABELS: Record<Style, () => string> = {
  capy: m.theme_style_capy,
  flat: m.theme_style_flat,
};

export function StyleChooser() {
  const { style, setStyle } = useTheme();
  return (
    <SegmentedControl
      label={m.settings_style()}
      onChange={setStyle}
      options={STYLES.map((s) => ({
        label: STYLE_LABELS[s.value](),
        value: s.value,
      }))}
      value={style}
    />
  );
}
