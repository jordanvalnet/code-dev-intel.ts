import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { FileOutlineItem, SymbolNotFoundResult } from '../../../services/code-intel-mcp/src/contracts.ts';
import {
  findCallersBySymbol,
  findDefinitionsBySymbol,
  findReferencesBySymbol,
  getFileOutline,
  getSymbolContent,
  SymbolNotFoundError
} from '../../../services/code-intel-mcp/src/typescript-symbol-service.ts';
import { createToolPayload } from '../../../services/code-intel-mcp/src/tool-handler.ts';

/**
 * One workspace for the whole file: a repository class behind a port, the use case that
 * calls it, and the shapes an outline has to cope with (object literal, namespace,
 * class expression, unnamed default export).
 */
const FILES: Record<string, string> = {
  'tsconfig.json': JSON.stringify({
    compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true },
    include: ['src']
  }),
  'src/use-case.ts': [
    'export class ListInvoicesUseCase {',
    '  listInvoices(customer: string): string[] {',
    '    return [customer];',
    '  }',
    '}',
    ''
  ].join('\n'),
  'src/repository.ts': [
    "import { ListInvoicesUseCase } from './use-case';",
    "import { join, resolve as resolvePath } from 'node:path';",
    "import * as os from 'node:os';",
    '',
    'export interface InvoicePort {',
    '  label: string;',
    '  findByCustomer(customer: string): string[];',
    '}',
    '',
    'export class InvoiceRepository implements InvoicePort {',
    "  label = 'invoices';",
    '  private cache = new Map<string, string[]>();',
    '  constructor(private readonly useCase: ListInvoicesUseCase) {}',
    '  get size(): number {',
    '    return this.cache.size;',
    '  }',
    '  set size(value: number) {',
    '    void value;',
    '  }',
    '  findByCustomer(customer: string): string[] {',
    '    const rows = this.useCase.listInvoices(customer);',
    '    return rows;',
    '  }',
    '  findByPeriod = (period: number[]): string[] => {',
    "    return [join('a', String(period.length)), resolvePath('.'), os.EOL];",
    '  };',
    '  static create(): InvoiceRepository {',
    '    return new InvoiceRepository(new ListInvoicesUseCase());',
    '  }',
    '}',
    '',
    'export class ArchiveRepository {',
    '  findByCustomer(): number {',
    '    return 1;',
    '  }',
    '}',
    '',
    'export const mailer = {',
    '  retries: 3,',
    '  send(): number {',
    '    return 1;',
    '  },',
    '  queue: {',
    '    flush(): number {',
    '      return 2;',
    '    }',
    '  },',
    '  stop: () => 2',
    '};',
    '',
    'export namespace Formatting {',
    '  export function pad(): number {',
    '    return 1;',
    '  }',
    '}',
    '',
    'export function buildOrder(): string {',
    '  const total = 1;',
    '  return String(total);',
    '}',
    '',
    'export function buildRefund(): string {',
    '  const total = 2;',
    '  return String(total);',
    '}',
    '',
    'export { ListInvoicesUseCase as Renamed };',
    ''
  ].join('\n'),
  'src/shapes.ts': [
    'export const Widget = class {',
    '  render(): string {',
    "    return 'x';",
    '  }',
    '};',
    '',
    'declare const untyped: any;',
    'export const viaAny = untyped.mystery();',
    '',
    '// listInvoices is only mentioned in this comment',
    "export const text = 'listInvoices';",
    ''
  ].join('\n'),
  'src/keys.ts': [
    'export const headers = {',
    "  'content-type': 'json',",
    "  'home.title': 'Home'",
    '};',
    "export const picked = headers['content-type'];",
    ''
  ].join('\n'),
  'src/default-export.ts': ['export default class {', '  run(): number {', '    return 1;', '  }', '}', ''].join('\n'),
  'src/default-user.ts': [
    "import Runner from './default-export';",
    'export const value = new Runner().run();',
    ''
  ].join('\n')
};

// Every call builds a TypeScript program, and several tests make a few of them: on a
// loaded CI runner that does not fit the suite's default timeout.
vi.setConfig({ testTimeout: 60_000 });

let root = '';

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'dev-intel-symbol-lookup-'));
  for (const [relativePath, content] of Object.entries(FILES)) {
    const absolutePath = join(root, ...relativePath.split('/'));
    mkdirSync(resolve(absolutePath, '..'), { recursive: true });
    writeFileSync(absolutePath, content, 'utf8');
  }
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function notFound(run: () => unknown): SymbolNotFoundResult {
  try {
    run();
  } catch (error) {
    if (error instanceof SymbolNotFoundError) {
      return error.result;
    }
    throw error;
  }
  throw new Error('expected the symbol not to be found');
}

function names(items: FileOutlineItem[] | undefined): string[] {
  return (items ?? []).map((item) => item.name);
}

/** `members.constructor` reads as Object's own to the type checker; this reads the entry. */
function membersOfKind(item: FileOutlineItem | undefined, kind: string): FileOutlineItem[] | undefined {
  return Object.entries(item?.members ?? {}).find(([memberKind]) => memberKind === kind)?.[1];
}

describe('a symbol that is not in the file', () => {
  it('is answered with the closest names in the file, not with an error to give up on', () => {
    const result = notFound(() => getSymbolContent(root, 'src/repository.ts', 'findByCustomr'));

    expect(result.found).toBe(false);
    expect(result.reason).toBe('symbol-not-in-file');
    expect(result.sourceFilePath).toBe('src/repository.ts');
    // The typo ranks above the names that merely share a word with it.
    expect(result.similarInFile.slice(0, 3).map((entry) => entry.name)).toEqual([
      'InvoicePort.findByCustomer',
      'InvoiceRepository.findByCustomer',
      'ArchiveRepository.findByCustomer'
    ]);
    expect(result.similarInFile).toContainEqual({ name: 'InvoiceRepository.findByPeriod', kind: 'property', line: 24 });
    expect(result.notice).toContain('"findByCustomr" is not declared or used in src/repository.ts');
    expect(result.notice).toContain('similarInFile');
  });

  it('says where the name is declared when it lives in another file', () => {
    // The use case method, asked for in the repository that does not have it: the
    // mistake this result exists to make recoverable in one call.
    const result = notFound(() => getSymbolContent(root, 'src/shapes.ts', 'listInvoices'));

    expect(result.reason).toBe('symbol-not-in-file');
    expect(result.declaredElsewhere).toEqual([
      { name: 'ListInvoicesUseCase.listInvoices', kind: 'method', filePath: 'src/use-case.ts', line: 2 }
    ]);
    expect(result.notice).toContain('declaredElsewhere');
  });

  it('suggests names that share a word with the one asked for', () => {
    const result = notFound(() => getSymbolContent(root, 'src/repository.ts', 'findInvoice'));

    expect(result.similarInFile.map((entry) => entry.name)).toEqual(
      expect.arrayContaining(['InvoiceRepository.findByCustomer', 'InvoiceRepository.findByPeriod', 'InvoiceRepository'])
    );
    // Locals are not something a caller navigates to.
    expect(result.similarInFile.some((entry) => entry.name.endsWith('.rows'))).toBe(false);
    expect(result.similarInFile.length).toBeLessThanOrEqual(8);
  });

  it('points at getFileOutline and findSymbol when it has nothing to suggest', () => {
    const result = notFound(() => findReferencesBySymbol(root, 'src/repository.ts', 'zzz'));

    expect(result.similarInFile).toEqual([]);
    expect(result.declaredElsewhere).toEqual([]);
    expect(result.notice).toContain('getFileOutline');
    expect(result.notice).toContain('findSymbol');
  });

  it('is the same answer for every tool that takes filePath and symbol', () => {
    for (const run of [
      () => findDefinitionsBySymbol(root, 'src/repository.ts', 'zzz'),
      () => findReferencesBySymbol(root, 'src/repository.ts', 'zzz'),
      () => findCallersBySymbol(root, 'src/repository.ts', 'zzz'),
      () => getSymbolContent(root, 'src/repository.ts', 'zzz')
    ]) {
      expect(notFound(run).reason).toBe('symbol-not-in-file');
    }
  });

  it('never matches a partial name or a mention in a comment as raw text', () => {
    // `findBy` is the start of three method names, and `listInvoices` appears in
    // src/shapes.ts in a comment and in a string only. Both used to be answered with
    // whatever symbol sat at that position, under the name that was asked for.
    expect(notFound(() => getSymbolContent(root, 'src/repository.ts', 'findBy')).reason).toBe('symbol-not-in-file');
    expect(notFound(() => findReferencesBySymbol(root, 'src/shapes.ts', 'listInvoices')).reason).toBe(
      'symbol-not-in-file'
    );
  });

  it('says so when the name is used but the type checker resolves it to nothing', () => {
    for (const run of [
      () => getSymbolContent(root, 'src/shapes.ts', 'untyped.mystery'),
      () => findDefinitionsBySymbol(root, 'src/shapes.ts', 'mystery'),
      () => findReferencesBySymbol(root, 'src/shapes.ts', 'mystery')
    ]) {
      const result = notFound(run);
      expect(result.reason).toBe('definition-not-resolved');
      expect(result.notice).toContain('the type checker finds no declaration');
    }
  });

  it('reaches the caller as a normal tool result', () => {
    const payload = createToolPayload('getSymbolContent', {
      workspaceRoot: root,
      filePath: 'src/repository.ts',
      symbol: 'findByCustomr'
    });

    expect(payload.ok).toBe(true);
    expect(payload.error).toBeUndefined();
    expect(payload.data).toMatchObject({ found: false, reason: 'symbol-not-in-file', symbol: 'findByCustomr' });
  });
});

describe('qualified names', () => {
  it('picks the member of the named class', () => {
    const repository = getSymbolContent(root, 'src/repository.ts', 'InvoiceRepository.findByCustomer');
    expect(repository.startLine).toBe(20);
    expect(repository.content).toContain('this.useCase.listInvoices(customer)');
    expect(repository.notice).toBeUndefined();

    const archive = getSymbolContent(root, 'src/repository.ts', 'ArchiveRepository.findByCustomer');
    expect(archive.startLine).toBe(33);
    expect(archive.content).toContain('return 1;');
  });

  it('reaches a constructor, an accessor, a parameter property, an interface member and an enum-like member', () => {
    expect(getSymbolContent(root, 'src/repository.ts', 'InvoiceRepository.constructor').content).toBe(
      'constructor(private readonly useCase: ListInvoicesUseCase) {}'
    );
    expect(getSymbolContent(root, 'src/repository.ts', 'InvoiceRepository.size').content).toContain('get size()');
    expect(getSymbolContent(root, 'src/repository.ts', 'InvoiceRepository.useCase').content).toBe(
      'private readonly useCase: ListInvoicesUseCase'
    );
    expect(getSymbolContent(root, 'src/repository.ts', 'InvoicePort.label').content).toBe('label: string;');
  });

  it('reaches the members of an object literal, a namespace and a class expression', () => {
    expect(getSymbolContent(root, 'src/repository.ts', 'mailer.stop').content).toBe('stop: () => 2');
    expect(getSymbolContent(root, 'src/repository.ts', 'mailer.queue.flush').content).toContain('return 2;');
    expect(getSymbolContent(root, 'src/repository.ts', 'Formatting.pad').content).toContain('function pad()');
    expect(getSymbolContent(root, 'src/shapes.ts', 'Widget.render').content).toContain('render(): string');
  });

  it('follows a member written as an expression to the file that declares it', () => {
    const result = getSymbolContent(root, 'src/repository.ts', 'useCase.listInvoices');

    expect(result.declarationFilePath).toBe('src/use-case.ts');
    expect(result.content).toContain('listInvoices(customer: string)');
  });

  it('answers the other symbol tools for the member that was named', () => {
    const references = findReferencesBySymbol(root, 'src/repository.ts', 'InvoiceRepository.constructor');
    // The declaration and the `new InvoiceRepository(...)` in `create`.
    expect(references.byFile['src/repository.ts']).toEqual(['13:3', '28:16']);

    const callers = findCallersBySymbol(root, 'src/use-case.ts', 'ListInvoicesUseCase.listInvoices');
    expect(callers.callers.map((caller) => caller.callerSymbol)).toEqual(['findByCustomer']);
  });

  it('is not found, with suggestions, when the class has no such member', () => {
    const result = notFound(() => getSymbolContent(root, 'src/repository.ts', 'InvoiceRepository.findByCustomr'));

    expect(result.similarInFile[0]?.name).toMatch(/\.findByCustomer$/);
  });
});

describe('a bare name that fits several declarations', () => {
  it('answers for the first at the outermost depth and names the others', () => {
    const result = getSymbolContent(root, 'src/repository.ts', 'findByCustomer');

    expect(result.startLine).toBe(7);
    expect(result.content).toBe('findByCustomer(customer: string): string[];');
    expect(result.notice).toBe(
      '"findByCustomer" fits 3 declarations in this file. This answer is for InvoicePort.findByCustomer (line 7). ' +
        'Others: InvoiceRepository.findByCustomer (line 20), ArchiveRepository.findByCustomer (line 33). ' +
        'Pass one of these names as symbol to choose.'
    );
  });

  it('carries the same notice on the find tools', () => {
    const references = findReferencesBySymbol(root, 'src/repository.ts', 'findByCustomer');

    expect(references.notice).toContain('This answer is for InvoicePort.findByCustomer (line 7)');
  });

  it('lets a local be chosen by the function that declares it', () => {
    expect(getSymbolContent(root, 'src/repository.ts', 'total').notice).toContain('buildRefund.total (line 63)');
    expect(getSymbolContent(root, 'src/repository.ts', 'buildRefund.total').content).toBe('total = 2');
  });

  it('does not call a getter and its setter an ambiguity', () => {
    expect(getSymbolContent(root, 'src/repository.ts', 'size').notice).toBeUndefined();
  });
});

describe('getSymbolContent returns the symbol that was asked for', () => {
  it('returns a namespace, not the whole file', () => {
    const result = getSymbolContent(root, 'src/repository.ts', 'Formatting');

    expect(result.startLine).toBe(51);
    expect(result.endLine).toBe(55);
    expect(result.content.startsWith('export namespace Formatting {')).toBe(true);
  });

  it('still follows an import and a re-export to the declaration', () => {
    for (const symbol of ['ListInvoicesUseCase', 'Renamed']) {
      const result = getSymbolContent(root, 'src/repository.ts', symbol);
      expect(result.declarationFilePath).toBe('src/use-case.ts');
      expect(result.content.startsWith('export class ListInvoicesUseCase {')).toBe(true);
    }
  });

  it('still reaches a member named by a string, dots included', () => {
    expect(getSymbolContent(root, 'src/keys.ts', 'content-type').content).toBe("'content-type': 'json'");
    expect(getSymbolContent(root, 'src/keys.ts', 'home.title').content).toBe("'home.title': 'Home'");
    expect(findReferencesBySymbol(root, 'src/keys.ts', 'content-type').count).toBe(2);
  });

  it('answers for an unnamed default export under the name `default`', () => {
    expect(getSymbolContent(root, 'src/default-export.ts', 'default').content.startsWith('export default class {')).toBe(
      true
    );
    expect(getSymbolContent(root, 'src/default-export.ts', 'default.run').startLine).toBe(2);
    expect(Object.keys(findReferencesBySymbol(root, 'src/default-export.ts', 'default').byFile)).toContain(
      'src/default-user.ts'
    );
  });
});

describe('getFileOutline members', () => {
  it('lists every member of a class under it, in source order', () => {
    const outline = getFileOutline(root, 'src/repository.ts', { summaryOnly: true });
    const repository = outline.symbolsByKind.class?.find((item) => item.name === 'InvoiceRepository');

    expect(names(outline.symbolsByKind.class)).toEqual(['InvoiceRepository', 'ArchiveRepository']);
    expect(Object.keys(repository?.members ?? {}).sort()).toEqual(['constructor', 'getter', 'method', 'property', 'setter']);
    expect(names(membersOfKind(repository, 'constructor'))).toEqual(['constructor']);
    expect(names(repository?.members?.method)).toEqual(['findByCustomer', 'create']);
    expect(names(repository?.members?.property)).toEqual(['label', 'cache', 'useCase', 'findByPeriod']);
    expect(names(repository?.members?.getter)).toEqual(['size']);
    expect(repository?.members?.method?.[0]).toEqual({
      name: 'findByCustomer',
      startLine: 20,
      startColumn: 3,
      endLine: 23,
      endColumn: 4
    });
  });

  it('gives each member a signature that is never its body', () => {
    const outline = getFileOutline(root, 'src/repository.ts');
    const members = outline.symbolsByKind.class?.find((item) => item.name === 'InvoiceRepository')?.members ?? {};
    const signatures = Object.values(members)
      .flat()
      .map((item) => item.signature);

    expect(signatures).toEqual(
      expect.arrayContaining([
        'constructor(useCase: ListInvoicesUseCase)',
        'method findByCustomer(customer: string): string[]',
        'method create(): InvoiceRepository',
        'property useCase: ListInvoicesUseCase',
        'property findByPeriod: (period: number[]) => string[]',
        'getter size(): number',
        'setter size(value: number)'
      ])
    );
    for (const signature of signatures) {
      expect(signature).not.toContain('\n');
      expect(signature).not.toContain('return');
    }
  });

  it('lists the methods of an interface and of an object literal, not their data fields', () => {
    const outline = getFileOutline(root, 'src/repository.ts', { summaryOnly: true });
    const port = outline.symbolsByKind.interface?.[0];
    const mailer = outline.symbolsByKind.const?.find((item) => item.name === 'mailer');

    expect(port?.members).toEqual({
      method: [{ name: 'findByCustomer', startLine: 7, startColumn: 3, endLine: 7, endColumn: 46 }]
    });
    expect(names(mailer?.members?.method)).toEqual(['send', 'stop']);
    // `queue` is kept because it holds a method, `retries` is data.
    expect(names(mailer?.members?.property)).toEqual(['queue']);
    expect(names(mailer?.members?.property?.[0]?.members?.method)).toEqual(['flush']);
  });

  it('lists the declarations of a namespace, the members of a class expression and of a default export', () => {
    const repository = getFileOutline(root, 'src/repository.ts', { summaryOnly: true });
    expect(names(repository.symbolsByKind.module?.[0]?.members?.function)).toEqual(['pad']);

    const shapes = getFileOutline(root, 'src/shapes.ts', { summaryOnly: true });
    expect(names(shapes.symbolsByKind.const?.find((item) => item.name === 'Widget')?.members?.method)).toEqual([
      'render'
    ]);

    const defaultExport = getFileOutline(root, 'src/default-export.ts', { summaryOnly: true });
    expect(names(defaultExport.symbolsByKind.class)).toEqual(['default']);
    expect(names(defaultExport.symbolsByKind.class?.[0]?.members?.method)).toEqual(['run']);
  });

  it('lists nothing under a function', () => {
    const outline = getFileOutline(root, 'src/repository.ts', { summaryOnly: true });

    expect(names(outline.symbolsByKind.function)).toEqual(['buildOrder', 'buildRefund']);
    for (const item of outline.symbolsByKind.function ?? []) {
      expect(item.members).toBeUndefined();
    }
  });

  it('applies symbolKinds to members and keeps the container that carries them', () => {
    const outline = getFileOutline(root, 'src/repository.ts', { summaryOnly: true, symbolKinds: ['method'] });

    // Nothing at the top level is a method: each entry is there to carry some, and so is
    // `mailer.queue`. Everything at the end of a branch is a method.
    const leafKinds = (byKind: Record<string, FileOutlineItem[]>): string[] =>
      Object.entries(byKind).flatMap(([kind, items]) =>
        items.flatMap((item) => (item.members ? leafKinds(item.members) : [kind]))
      );

    expect(Object.keys(outline.symbolsByKind).sort()).toEqual(['class', 'const', 'interface']);
    expect(new Set(leafKinds(outline.symbolsByKind))).toEqual(new Set(['method']));
    expect(names(outline.symbolsByKind.const)).toEqual(['mailer']);

    const classesOnly = getFileOutline(root, 'src/repository.ts', { summaryOnly: true, symbolKinds: ['class'] });
    expect(Object.keys(classesOnly.symbolsByKind)).toEqual(['class']);
    expect(classesOnly.symbolsByKind.class?.every((item) => item.members === undefined)).toBe(true);
  });
});

describe('getFileOutline imports', () => {
  it('leaves import bindings out by default and says how many', () => {
    const outline = getFileOutline(root, 'src/repository.ts', { summaryOnly: true });

    expect(outline.symbolsByKind.import).toBeUndefined();
    expect(outline.omittedImports).toBe(4);
    // A re-export is not an import: it is part of what the file offers.
    expect(names(outline.symbolsByKind.alias)).toEqual(['Renamed']);
  });

  it('lists them on request', () => {
    const outline = getFileOutline(root, 'src/repository.ts', { summaryOnly: true, symbolKinds: ['import'] });

    expect(names(outline.symbolsByKind.import)).toEqual(['ListInvoicesUseCase', 'join', 'resolvePath', 'os']);
    expect(Object.keys(outline.symbolsByKind)).toEqual(['import']);
    expect(outline.omittedImports).toBeUndefined();
  });

  it('does not report imports as left out when the caller chose the kinds', () => {
    const outline = getFileOutline(root, 'src/repository.ts', { summaryOnly: true, symbolKinds: ['function'] });

    expect(outline.omittedImports).toBeUndefined();
  });
});
