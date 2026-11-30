import { useMemo } from "react";
import { View } from "react-native";
import Svg, { Path, Rect } from "react-native-svg";
import { qrPath } from "@/lib/qr";
import { colors } from "@/design/tokens";

/** A QR code of the text, ink on white with its quiet zone, `size` points wide. */
export function QrCode({ value, size = 176, label }: { value: string; size?: number; label?: string }) {
  const { size: modules, d } = useMemo(() => qrPath(value), [value]);
  return (
    <View accessible accessibilityRole="image" accessibilityLabel={label ?? value} style={{ width: size, height: size }}>
      <Svg width={size} height={size} viewBox={`0 0 ${modules} ${modules}`}>
        <Rect width={modules} height={modules} fill="#FFFFFF" />
        {/* A hair of stroke closes the seams a scaled drawing can leave between rows. */}
        <Path d={d} fill={colors.text} stroke={colors.text} strokeWidth={0.04} />
      </Svg>
    </View>
  );
}
