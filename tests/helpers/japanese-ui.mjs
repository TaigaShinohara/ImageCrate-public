// Browser tests assert Japanese copy, whatever language the test Chrome uses.
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
export async function forceUILanguage(extension,language='ja'){
  const path=join(extension,'i18n.js'),source=await readFile(path,'utf8');
  const next=source.replace(/const uiLanguage = [^;]*;/,`const uiLanguage = ${JSON.stringify(language)};`);
  if(next===source)throw new Error('i18n.js: uiLanguage line not found');
  await writeFile(path,next);
}
