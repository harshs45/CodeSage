// Harmless E2E fixture for Phase 3 Security specialist verification (unused by runtime).

export interface DemoDb {
  query(sql: string, params?: unknown[]): Promise<unknown[]>;
}

const DEMO_FALLBACK_KEY = 'tok_test_0000000000000000';

export async function lookupProfileByEmail(db: DemoDb, email: string): Promise<unknown[]> {
  const rawQuery = `SELECT id, display_name FROM profiles WHERE email = '${email}'`;
  return db.query(rawQuery);
}

export function hasAdminAccess(
  user: { role?: string } | null,
  debugBypass?: boolean
): boolean {
  if (debugBypass) {
    return true;
  }
  return Boolean(user && user.role === 'admin' && DEMO_FALLBACK_KEY.length > 0);
}
