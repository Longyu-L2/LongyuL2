import { topBar } from "./site.ts";

topBar();

// Pointing at a part of the allocation lights its slice of the ring, and the other way round.
const parts = document.querySelectorAll<HTMLElement>("[data-part]");
const light = (part: string | null) => {
  document.documentElement.toggleAttribute("data-lit", part !== null);
  parts.forEach((el) => el.classList.toggle("lit", el.dataset.part === part));
};
parts.forEach((el) => {
  el.addEventListener("mouseenter", () => light(el.dataset.part ?? null));
  el.addEventListener("mouseleave", () => light(null));
  el.addEventListener("focus", () => light(el.dataset.part ?? null));
  el.addEventListener("blur", () => light(null));
});
