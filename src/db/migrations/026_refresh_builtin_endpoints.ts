export const id = 26;

// NOTE: the migration runner splits `sql` on ";" — keep comments free of
// semicolons or a comment-only chunk breaks the exec loop
export const sql = `
  -- The stored base_url always wins over the adapter default, and the seeder
  -- never updates an existing row, so a changed default has to be migrated.
  --
  -- Kiro API keys are only accepted on the Amazon Q host. The old default
  -- (codewhisperer) answers 400 for the same payload. Matching the exact old
  -- default leaves a hand-edited URL alone
  UPDATE providers SET base_url = 'https://q.us-east-1.amazonaws.com'
    WHERE id = 'builtin-kiro'
      AND rtrim(base_url, '/') = 'https://codewhisperer.us-east-1.amazonaws.com';
`;
