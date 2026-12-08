// Pets and wildlife. The detector labels them dog, cat, and animal (birds, horses, sheep, cows, bears: COCO's other
// animals, services/detect COCO91). They are moments like any other (listed, counted on the Now page's chips, the
// Moments page's Animals filter, history facets), but never an alert or a push unless a camera lists the label
// itself: alerts.labels defaults to person, and every push path needs the label in the camera's notify.labels.
//
// The one way in that the labels alone don't close: Claude checking a "person" track and answering that it is really a
// dog, yet calling it real (is_real true). 14 of 1,940 verdicts on the reference install did that (all back-yard dogs on the deck,
// 2026-10-29..11-26); on a camera that pushes, each would have gone out as "Person". isAnimalVerdict catches it. Since
// 2026-12-07 the verifier hushes any real answer of another kind (verifier.ts statusOf); this stays for verdicts stored before.

export const ANIMAL_LABELS = new Set(["dog", "cat", "animal"]);

/** Claude's `actual` (describer.ts) → the detector label it is. */
const ACTUAL_LABEL: Record<string, string> = { dog: "dog", cat: "cat", other_animal: "animal" };

/** Claude says the thing is an animal, and that animal's label isn't one the caller wants (notify or loiter labels). */
export function isAnimalVerdict(v: { actual?: string } | undefined | null, wanted: readonly string[]): boolean {
  const label = ACTUAL_LABEL[v?.actual ?? ""];
  return !!label && !wanted.includes(label);
}
