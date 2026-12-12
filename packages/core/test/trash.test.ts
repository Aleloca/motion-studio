// @vitest-environment node
/** Decision 915: a core built without a trash refuses to delete (the platform passes its server trash). */
import { describe, expect, it } from 'vitest';
import { noTrash } from '../src/trash.ts';

describe('noTrash', () => {
  it('a core without a trash refuses with trash-unavailable', async () => {
    await expect(noTrash('/x')).rejects.toMatchObject({ apiCode: 'trash-unavailable', status: 409 });
  });
});
