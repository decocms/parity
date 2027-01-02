/**
 * The names of a component's pictures (`component-shot.ts`), apart from the code that takes them: what reads them (the
 * card, the door that serves them) must not import a browser and a preview builder, nor the imports those bring.
 */

/** The file of one picture: the dispatch, the attempt, the side, the viewport. The door serves only this shape. */
export const SHOT_FILE = /^c-[\w-]+\.jpg$/;
