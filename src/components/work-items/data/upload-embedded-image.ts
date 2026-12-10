/**
 * One image uploaded for a page's content or a canvas (sub-phase 4.4c;
 * docs/porting/maps/4.4.md, "Attachments on items, comments and pages"). A
 * module of its own, imported only by the page editor's and the canvas's
 * on-demand chunks, so no item page's first load carries it.
 *
 * Written fresh for Islestone.
 */
/**
 * Upload one image for a page's content or a canvas (4.4c): an `EMBEDDED`
 * attachment of the page, answered by its id once the bytes are complete.
 * The file is then checked; the caller shows it when it is available.
 */
export async function uploadEmbeddedImage(apiUrl: (path: string) => string, pageId: string, file: File): Promise<string> {
    // The uploader (and Uppy behind it) stays in `use-uploads.ts`, the one module that names `@uppy/*`.
    const { createUploader, uploadRouteOf } = await import('./use-uploads');
    const route = uploadRouteOf({ pageId, target: 'EMBEDDED' });
    const { uppy, attachmentOf } = await createUploader(apiUrl(route.path), route);
    try {
        return await new Promise<string>((resolve, reject) => {
            uppy.on('upload-success', (_file, response) => {
                const id = attachmentOf(response.uploadURL);
                if (id) resolve(id);
                else reject(new Error('The upload finished without an attachment.'));
            });
            uppy.on('upload-error', (_file, error) => reject(error));
            uppy.addFile({ name: file.name || 'image', type: file.type || 'application/octet-stream', data: file, meta: { filename: file.name || 'image' } });
        });
    } finally {
        uppy.destroy();
    }
}

