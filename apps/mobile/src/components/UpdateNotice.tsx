/**
 * The Android app's update notice: a card when a newer release is out, and a sheet that stays when this
 * version is below the minimum the API names. Browsers always run the latest site and see nothing.
 */
import Constants from "expo-constants";
import { Linking, Platform, View } from "react-native";
import { useApp } from "@/lib/app-state";
import { fill } from "@/lib/format";
import { useResource } from "@/lib/resources";
import { updateState, type AndroidRelease } from "@/lib/app-update";
import { space } from "@/design/tokens";
import { Button, Callout, T } from "@/components/ui";
import { Sheet } from "@/components/Sheet";

export function UpdateNotice() {
  return Platform.OS === "android" ? <AndroidUpdate /> : null;
}

function AndroidUpdate() {
  const { t } = useApp();
  const release = useResource<AndroidRelease>("/v1/app/android").data ?? null;
  const own = Number(Constants.expoConfig?.android?.versionCode ?? 0);
  const state = updateState(own, release);
  if (!release || state === "current") return null;
  const open = () => void Linking.openURL(release.url).catch(() => undefined);
  const version = release.version ?? "";
  if (state === "available") {
    return <Callout icon="download" title={t("updateAvailable")} body={fill(t("updateAvailableBody"), { version })} onPress={open} />;
  }
  return (
    <Sheet visible title={t("updateNeeded")} onClose={() => undefined} closeLabel={t("close")}>
      <View style={{ gap: space.md }}>
        <T>{fill(t("updateNeededBody"), { version })}</T>
        <Button title={t("updateDownload")} icon="download" onPress={open} />
      </View>
    </Sheet>
  );
}
