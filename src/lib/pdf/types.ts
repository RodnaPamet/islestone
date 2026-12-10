/**
 * PDF document types.
 *
 * Copied from inflect-compliance `src/lib/pdf/types.ts` at
 * 5528464fc54a8681956f3b9ce23ca9c075f0420e (BUSL-1.1) and adapted
 * (`PROVENANCE.md`): the report kinds, the watermark and the framework are
 * gone (Islestone's one document is a checklist record's filed copy), the
 * metadata names a document language for the tagged PDF, and the table
 * options take a structure parent.
 */

export interface DocumentMeta {
    /** The workspace's name: the document's Author. */
    workspaceName: string;
    /** The document's title (its Title, shown by viewers instead of the file name). */
    title: string;
    subject?: string;
    /** ISO 8601, the moment the document was made. */
    generatedAt: string;
    /** The document's language, a BCP 47 tag (the labels' language). */
    lang: string;
    /** The content's SHA-256, printed in every page's footer. */
    contentHash?: string;
}

export interface TableColumn {
    key: string;
    header: string;
    width: number; // points
    align?: 'left' | 'center' | 'right';
}

export interface TableRenderOptions {
    headerBg?: string;
    headerColor?: string;
    altRowBg?: string;
    fontSize?: number;
    rowPadding?: number;
    startY?: number;
}

export interface TotalsRow {
    /** Map of column key → display value for totals */
    values: Record<string, string>;
    /** Background color */
    bg?: string;
}

export interface SummaryMetric {
    label: string;
    value: string | number;
}
