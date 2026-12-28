import { describe, expect, it } from 'vitest';
import { diffLanguageForPath } from './diffLanguage';

describe('diffLanguageForPath', () => {
    it('maps common source paths and ignores unknown or missing files', () => {
        expect(diffLanguageForPath('src/app.tsx')).toBe('typescript');
        expect(diffLanguageForPath('scripts/run.sh')).toBe('bash');
        expect(diffLanguageForPath('README.md')).toBe('markdown');
        expect(diffLanguageForPath('Makefile')).toBeNull();
        expect(diffLanguageForPath('src/file.unknown')).toBeNull();
        expect(diffLanguageForPath(null)).toBeNull();
    });
});
