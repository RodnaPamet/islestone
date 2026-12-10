'use client';

/**
 * A held file's two acts on its row (sub-phase 4.4c; docs/porting/maps/4.4.md,
 * "Rules no decision names (4.4c, as built)"; decisions 462 and 520): "Check
 * again" and "Allow this file", each shown only where the server said so
 * (`recheckable`, `allowable`). Loaded on demand by `AttachmentList`, for a
 * row that offers one: a held file is rare, so its buttons, its requests
 * (`useHeldFileActions`) and the Owner's dialog stay out of every page's
 * first load.
 *
 * Written fresh for Islestone.
 */
import { useTranslations } from 'next-intl';
import { useState, type FormEvent } from 'react';

import { Button } from '@inflect/ui/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Modal } from '@/components/ui/modal';
import { Textarea } from '@/components/ui/textarea';
import { ALLOW_REASON_MAX, ALLOW_REASON_MIN, type AttachmentData } from '@/lib/files/attachments';

import { useHeldFileActions } from '../data/use-held-file-actions';

export default function HeldFileActions({ attachment, onChanged }: { attachment: AttachmentData; onChanged?: () => void }) {
    const tHeldRow = useTranslations('workItems.attachments');
    const held = useHeldFileActions(onChanged);
    const [allowing, setAllowing] = useState(false);
    return (
        <>
            {attachment.recheckable && (
                <Button
                    variant="ghost"
                    size="sm"
                    text={tHeldRow('recheck')}
                    aria-label={tHeldRow('recheckNamed', { name: attachment.fileName })}
                    onClick={() => void held.recheck(attachment)}
                />
            )}
            {attachment.allowable && (
                <Button variant="ghost" size="sm" text={tHeldRow('allow')} aria-label={tHeldRow('allowNamed', { name: attachment.fileName })} onClick={() => setAllowing(true)} />
            )}
            {allowing && <AllowFileDialog attachment={attachment} onClose={() => setAllowing(false)} onConfirm={(reason) => held.allow(attachment, reason)} />}
        </>
    );
}

/**
 * "Allow this file" (4.4c; decision 462): the Owner's reason, at least
 * {@link ALLOW_REASON_MIN} characters, before a held file becomes
 * downloadable. The file is never previewed or thumbnailed afterwards.
 */
function AllowFileDialog({
    attachment,
    onClose,
    onConfirm,
}: {
    attachment: AttachmentData;
    onClose: () => void;
    /** Returns a refusal's sentence, or null when done. */
    onConfirm: (reason: string) => Promise<string | null>;
}) {
    const tAllow = useTranslations('workItems.attachments');
    const [text, setText] = useState('');
    const [error, setError] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);
    const submit = async (e: FormEvent) => {
        e.preventDefault();
        const reason = text.trim();
        if (reason.length < ALLOW_REASON_MIN) return setError(tAllow('allowReasonShort', { min: ALLOW_REASON_MIN }));
        setSaving(true);
        const failure = await onConfirm(reason);
        setSaving(false);
        if (failure) setError(failure);
        else onClose();
    };
    const title = tAllow('allowTitle');
    return (
        <Modal
            showModal
            setShowModal={(v) => {
                const next = typeof v === 'function' ? v(true) : v;
                if (!next) onClose();
            }}
            title={title}
            onClose={onClose}
        >
            <Modal.Header title={title} description={tAllow('allowDescription', { name: attachment.fileName })} />
            <Modal.Form onSubmit={submit}>
                <Modal.Body>
                    <FormField label={tAllow('allowReason')} hint={tAllow('allowReasonHint', { min: ALLOW_REASON_MIN })}>
                        <Textarea id="allow-file-reason" value={text} onChange={(e) => setText(e.target.value)} rows={3} maxLength={ALLOW_REASON_MAX} />
                    </FormField>
                    {error && (
                        <p role="alert" className="mt-tight text-sm text-content-error">
                            {error}
                        </p>
                    )}
                </Modal.Body>
                <Modal.Footer>
                    <Modal.Actions>
                        <Button type="button" variant="secondary" text={tAllow('allowCancel')} onClick={onClose} />
                        <Button id="allow-file-confirm" type="submit" variant="primary" text={tAllow('allowConfirm')} loading={saving} />
                    </Modal.Actions>
                </Modal.Footer>
            </Modal.Form>
        </Modal>
    );
}
