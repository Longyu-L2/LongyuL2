import { parseLandingConfig } from "./landing-core.ts";
import { copyButtons, topBar, walletButton } from "./site.ts";

declare const __LANDING_CONFIG__: unknown;

topBar();
copyButtons();
walletButton(parseLandingConfig(__LANDING_CONFIG__));
// The second network's button (the test network's section) carries its details, so the script holds none.
const second = document.getElementById("add-second");
if (second) walletButton(parseLandingConfig({ ...second.dataset }), "add-second", "add-second-note");
