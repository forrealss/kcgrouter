export const id = 28;

// Thought signatures used to be keyed by the live Google access token (in plain
// text) and by the bare tool-call id, without the model. No current lookup
// matches those rows. The table is only a cache, so it is emptied.
export const sql = `
  DELETE FROM gemini_thought_signatures;
`;
