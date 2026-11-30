import { loadPdfJs, TFile } from 'obsidian';
import type { Vault } from 'obsidian';
import { normalizeVaultPath } from '../query/visibility';
import { escapePdfMarkdown, layoutPdfPage, pdfDocumentParagraphs, replacePdfSeparators } from './layout';
import type { PdfPageLayout, PdfTextItem, PdfViewport } from './layout';

interface PdfDocument {
	numPages: number;
	getPage(number: number): Promise<{
		getViewport(options: { scale: number }): PdfViewport;
		getTextContent(): Promise<{ items: (PdfTextItem | { type: string })[] }>;
		cleanup(): void;
	}>;
}

interface PdfJs {
	getDocument(options: {
		data: Uint8Array;
		isEvalSupported: boolean;
		cMapUrl: string;
		cMapPacked: boolean;
		standardFontDataUrl: string;
	}): { promise: Promise<PdfDocument>; destroy(): Promise<void> };
}

export const PDF_CONVERSION_LIMITS = 'Check the linked PDF for tables, figures, equations, and footnote placement.';

export function isPdfFile(file: unknown): file is TFile {
	return file instanceof TFile && file.extension.toLowerCase() === 'pdf';
}

export class PdfArticleConverter {
	private readonly pending = new Set<string>();

	constructor(private readonly vault: Vault) {}

	async convert(file: TFile, canConvert?: (source: string, destination: string) => boolean): Promise<{
		note: TFile;
		pages: number;
		pagesWithoutText: number[];
	}> {
		const source = file.path;
		const basename = replacePdfSeparators(file.basename, ' - ').replace(/\s+/g, ' ').trim();
		const destination = `${source.slice(0, source.lastIndexOf('/') + 1)}${basename || 'Document'} - PDF.md`;
		const key = normalizeVaultPath(destination).toLowerCase();
		const { mtime, size } = file.stat;
		const checkDestination = () => {
			if (canConvert && !canConvert(source, destination)) throw new Error('This PDF or its destination is outside agent access.');
			if (this.vault.getAbstractFileByPath(destination)) throw new Error('A Markdown note with this name already exists beside the PDF.');
		};
		checkDestination();
		if (this.pending.has(key)) throw new Error('A conversion to this note is already running.');
		this.pending.add(key);
		try {
			const pages = await readPdfPages(await this.vault.readBinary(file));
			const pagesWithoutText = pages.flatMap((page, index) => page.length ? [] : [index + 1]);
			if (!pages.length || pagesWithoutText.length === pages.length) {
				throw new Error('This PDF has no extractable text. Run OCR on the PDF first.');
			}
			checkDestination();
			if (this.vault.getFileByPath(source) !== file || file.stat.mtime !== mtime || file.stat.size !== size) {
				throw new Error('The PDF changed during conversion. Open the current PDF and try again.');
			}
			const note = await this.vault.create(destination, formatMarkdown(file.name, basename || 'Document', pages));
			return { note, pages: pages.length, pagesWithoutText };
		} finally {
			this.pending.delete(key);
		}
	}
}

async function readPdfPages(bytes: ArrayBuffer): Promise<string[][]> {
	const pdfjs = await loadPdfJs() as PdfJs;
	const task = pdfjs.getDocument({
		data: new Uint8Array(bytes),
		isEvalSupported: false,
		// The same packaged font assets Obsidian's PDF viewer uses.
		cMapUrl: '/lib/pdfjs/cmaps/',
		cMapPacked: true,
		standardFontDataUrl: '/lib/pdfjs/standard_fonts/',
	});
	try {
		const pdf = await task.promise;
		const pages: PdfPageLayout[] = [];
		for (let number = 1; number <= pdf.numPages; number++) {
			const page = await pdf.getPage(number);
			try {
				const { items } = await page.getTextContent();
				pages.push(layoutPdfPage(items, page.getViewport({ scale: 1 })));
			} finally {
				page.cleanup();
			}
		}
		return pdfDocumentParagraphs(pages);
	} catch (error) {
		if (error instanceof Error && error.name === 'PasswordException') throw new Error('Unlock the PDF before converting it.');
		throw error;
	} finally {
		await task.destroy();
	}
}

function formatMarkdown(filename: string, title: string, pages: readonly string[][]): string {
	const source = `./${encodeURIComponent(filename).replace(/[()]/g, char => char === '(' ? '%28' : '%29')}`;
	const blocks = [`# ${escapePdfMarkdown(title)}`, `[Open source PDF](${source})`, `Extracted PDF text. ${PDF_CONVERSION_LIMITS}`];
	for (const [index, paragraphs] of pages.entries()) {
		const page = index + 1;
		blocks.push(`## Page ${page}`, `[Open PDF page](${source}#page=${page})`);
		if (paragraphs.length) blocks.push(...paragraphs.map(escapePdfMarkdown));
		else blocks.push('*No extractable text on this page. Open the PDF page or use OCR.*');
	}
	return `${blocks.join('\n\n')}\n`;
}
