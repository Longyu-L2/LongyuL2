import { useEffect } from "react";
import { router, Tabs, usePathname } from "expo-router";
import { useApp } from "@/lib/app-state";
import { onReminderOpened } from "@/lib/reminders";
import { colors } from "@/design/tokens";
import { useWide } from "@/design/layout";
import { NavBar } from "@/components/NavBar";
import { NodePromo } from "@/components/NodePromo";
import { SignedIn } from "@/components/SignedIn";

export default function TabsLayout() {
  const { t, ready, signedIn } = useApp();
  const wide = useWide();
  const path = usePathname();
  // A tapped session reminder opens Mine, where the next session starts.
  useEffect(() => onReminderOpened(() => router.navigate("/mine")), []);
  // The Node page is public: a visitor who is not signed in sees its overview there, without the tabs.
  const open = ready && !signedIn && path === "/node";
  const tabs = (
    <Tabs
      tabBar={(props) => (open ? null : <NavBar {...props} />)}
      screenOptions={{
        headerShown: false,
        sceneStyle: { backgroundColor: colors.bg },
        // A side rail in a wide window, a bar along the bottom of a phone.
        tabBarPosition: wide ? "left" : "bottom",
      }}
    >
      <Tabs.Screen name="mine" options={{ title: t("tabMine") }} />
      <Tabs.Screen name="node" options={{ title: t("tabNodes") }} />
      <Tabs.Screen name="wallet" options={{ title: t("tabWallet") }} />
      <Tabs.Screen name="network" options={{ title: t("tabNetwork") }} />
      <Tabs.Screen name="profile" options={{ title: t("tabProfile") }} />
      {/* Opened from Profile (activity also from Wallet); the bar keeps that tab lit (see NavBar). */}
      <Tabs.Screen name="invites" options={{ title: t("invitesTitle") }} />
      <Tabs.Screen name="activity" options={{ title: t("activity") }} />
    </Tabs>
  );
  return open ? tabs : (
    <SignedIn setUp>
      {tabs}
      <NodePromo />
    </SignedIn>
  );
}
