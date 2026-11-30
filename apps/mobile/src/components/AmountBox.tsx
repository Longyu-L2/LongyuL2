/**
 * An amount of BNB as one block: what it is and where (a label and a chain), the balance, the
 * number large with BNB after it, and Max. Read-only, it shows what will arrive.
 */
import { useState, type ReactNode } from "react";
import { Platform, Pressable, StyleSheet, Text, TextInput, View, type TextStyle } from "react-native";
import { colors, fonts, radius, space, tabular } from "@/design/tokens";
import { T } from "./ui";

const webNoOutline = Platform.OS === "web" ? ({ outlineStyle: "none" } as unknown as TextStyle) : null;

export function AmountBox({ label, chain, note, value, onChange, onMax, maxLabel, accessibilityLabel, children }: {
  label: string;
  chain?: string;
  /** Right of the label: the balance. */
  note?: string;
  value: string;
  /** Absent: read-only. */
  onChange?: (v: string) => void;
  onMax?: () => void;
  maxLabel?: string;
  accessibilityLabel?: string;
  /** Under the number: a hint about it. */
  children?: ReactNode;
}) {
  const [focused, setFocused] = useState(false);
  return (
    <View style={[s.box, focused && { borderColor: colors.primary }]}>
      <View style={s.head}>
        <T variant="label" color={colors.textSoft}>{label}</T>
        {chain ? <T variant="caption" color={colors.text} numberOfLines={1} style={{ flexShrink: 1 }}>{chain}</T> : null}
        <View style={{ flex: 1 }} />
        {note ? <T variant="small" color={colors.textSoft} style={tabular} numberOfLines={1}>{note}</T> : null}
      </View>
      <View style={s.row}>
        {onChange ? (
          <TextInput
            value={value}
            onChangeText={onChange}
            placeholder="0"
            placeholderTextColor={colors.textFaint}
            selectionColor={colors.primary}
            keyboardType="decimal-pad"
            autoCorrect={false}
            accessibilityLabel={accessibilityLabel ?? label}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            style={[s.amount, tabular, webNoOutline]}
          />
        ) : (
          <Text numberOfLines={1} style={[s.amount, tabular, { color: value ? colors.text : colors.textFaint }]}>{value || "0"}</Text>
        )}
        {onMax ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={maxLabel}
            hitSlop={6}
            onPress={onMax}
            style={(st) => [s.max, (st.pressed || (st as { hovered?: boolean }).hovered) && { backgroundColor: "#D6EAFB" }]}
          >
            <T variant="caption" color={colors.primary}>{maxLabel}</T>
          </Pressable>
        ) : null}
        <T variant="headline" color={colors.textSoft}>BNB</T>
      </View>
      {children}
    </View>
  );
}

const s = StyleSheet.create({
  box: {
    backgroundColor: colors.bg,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.line,
    paddingHorizontal: space.lg,
    paddingTop: space.md,
    paddingBottom: space.lg,
    gap: space.sm,
  },
  head: { flexDirection: "row", alignItems: "center", gap: 6, minHeight: 20 },
  row: { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 40 },
  amount: {
    flex: 1,
    minWidth: 0,
    padding: 0,
    color: colors.text,
    fontFamily: fonts.heading,
    fontSize: 28,
    lineHeight: 36,
    letterSpacing: -0.6,
  },
  max: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: radius.pill, backgroundColor: colors.sky },
});
