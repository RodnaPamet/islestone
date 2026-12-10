'use client';

/**
 * The print view's "Print" button (sub-phase 4.1e): the browser's own print
 * dialog, which also saves as PDF. Hidden when printed.
 */
import { Button } from '@inflect/ui/components/ui/button';

export function PrintPageButton({ label }: { label: string }) {
    return <Button variant="secondary" text={label} className="print:hidden" onClick={() => window.print()} data-testid="page-print-button" />;
}
