/** Whether this Android app is the latest, from the release the API announces (GET /v1/app/android). */

export interface AndroidRelease {
  version: string | null;
  code: number;
  minCode: number;
  url: string;
}

export type UpdateState = "current" | "available" | "required";

/**
 * "required" below the minimum the API names, "available" when a newer release is out, otherwise
 * "current". An app that cannot read its own build number, or no release announced, is "current".
 */
export function updateState(ownCode: number, release: AndroidRelease | null | undefined): UpdateState {
  if (!release || !Number.isInteger(ownCode) || ownCode <= 0) return "current";
  if (release.minCode > ownCode) return "required";
  if (release.code > ownCode) return "available";
  return "current";
}
