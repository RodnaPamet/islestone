/**
 * What a canvas offers with work items (sub-phase 4.2c; decision 377):
 * `canvasAffordances`, the server's answer the canvas's bar renders, made of
 * the predicates the routes and usecases assert. A component never restates
 * these; this is where they are held.
 */
import { canvasAffordances } from '@/app-layer/policies/canvas.policies';
import { getPermissionsForRole } from '@/lib/permissions';

import { makeRequestContext } from '../../helpers/make-context';

describe('canvasAffordances', () => {
    it('offers a member every work-item write on a live canvas, and none that changes the canvas on an archived project', () => {
        const member = makeRequestContext('MEMBER', { appPermissions: getPermissionsForRole('MEMBER') });
        expect(canvasAffordances(member)).toEqual({ placeItems: true, createWorkItems: true, addDependencies: true });
        // A relation is the items' write, not the canvas's: an archived project's canvas still asks.
        expect(canvasAffordances(member, { archived: true })).toEqual({ placeItems: false, createWorkItems: false, addDependencies: true });
    });

    it('offers a viewer nothing', () => {
        const viewer = makeRequestContext('VIEWER', { appPermissions: getPermissionsForRole('VIEWER') });
        expect(canvasAffordances(viewer)).toEqual({ placeItems: false, createWorkItems: false, addDependencies: false });
    });

    it('follows each key a custom role takes away', () => {
        const base = getPermissionsForRole('MEMBER');
        const noCreate = makeRequestContext('MEMBER', { appPermissions: { ...base, work_items: { ...base.work_items, create: false } } });
        expect(canvasAffordances(noCreate)).toEqual({ placeItems: true, createWorkItems: false, addDependencies: true });
        const noEdit = makeRequestContext('MEMBER', { appPermissions: { ...base, work_items: { ...base.work_items, edit: false } } });
        expect(canvasAffordances(noEdit)).toEqual({ placeItems: true, createWorkItems: true, addDependencies: false });
        const noPages = makeRequestContext('MEMBER', { appPermissions: { ...base, pages: { ...base.pages, edit: false } } });
        expect(canvasAffordances(noPages)).toEqual({ placeItems: false, createWorkItems: false, addDependencies: true });
        const noProjects = makeRequestContext('MEMBER', { appPermissions: { ...base, projects: { ...base.projects, view: false } } });
        expect(canvasAffordances(noProjects)).toEqual({ placeItems: false, createWorkItems: false, addDependencies: false });
    });
});
