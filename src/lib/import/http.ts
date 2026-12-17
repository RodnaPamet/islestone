/**
 * The imports' switch at the route (sub-phase 5.5a; docs/imports.md, "The
 * switch"; the map's rule 1): while `IMPORTS` closes imports, every import
 * route answers one 404 before its permission check, so a closed feature is
 * the same answer to every caller and writes no `AUTHZ_DENIED`.
 *
 * Written fresh for Islestone (calendar sync's `whenCalendarSyncOpen` is the
 * pattern).
 */
import { NextResponse, type NextRequest } from 'next/server';

import { isImportOpen } from './switch';

export function whenImportsOpen<A extends unknown[]>(handler: (req: NextRequest, ...rest: A) => Promise<Response>) {
    return async (req: NextRequest, ...rest: A): Promise<Response> => {
        if (!isImportOpen()) return NextResponse.json({ error: { code: 'NOT_FOUND', message: 'Not Found' } }, { status: 404 });
        return handler(req, ...rest);
    };
}
