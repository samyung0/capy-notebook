import { SegmentedControl } from '@/components/ui/TwoWaySwitch';
import { m } from '@/i18n';
import { STYLES, useTheme } from '@/theme/theme';

export function StyleChooser() {
  const { style, setStyle } = useTheme();
  return (
    <SegmentedControl
      label={m.settings_style()}
      onChange={setStyle}
      options={STYLES}
      value={style}
    />
  );
}
