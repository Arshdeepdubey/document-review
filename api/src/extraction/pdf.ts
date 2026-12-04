import fs from 'node:fs/promises';
import { extractText, getDocumentProxy } from 'unpdf';

/** PDF bytes -> plain text. Pages joined with a blank line. */
export async function parsePdf(filePath: string): Promise<string> {
  const bytes = await fs.readFile(filePath);
  const pdf = await getDocumentProxy(new Uint8Array(bytes));
  const { text } = await extractText(pdf, { mergePages: false });
  return (text as string[]).join('\n\n');
}
