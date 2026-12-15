import { describe, it, expect } from 'vitest';
import { driveWritesPossible, capDriveConfigAtRead, parseDrivePathConfig } from './drive-path-rules.js';

describe('driveWritesPossible', () => {
  it('is true when the default level is write', () => {
    expect(driveWritesPossible({ defaultLevel: 'write', rules: [] })).toBe(true);
  });

  it('is true when the default is read but one folder is writable', () => {
    expect(
      driveWritesPossible({
        defaultLevel: 'read',
        rules: [
          { folderId: 'a', permission: 'blocked' },
          { folderId: 'b', permission: 'write' },
        ],
      })
    ).toBe(true);
  });

  it('is true when the default is blocked but one folder is writable', () => {
    expect(driveWritesPossible({ defaultLevel: 'blocked', rules: [{ folderId: 'b', permission: 'write' }] })).toBe(true);
  });

  it('is false when the default is read and no folder is writable', () => {
    expect(driveWritesPossible({ defaultLevel: 'read', rules: [{ folderId: 'a', permission: 'read' }] })).toBe(false);
  });

  it('is false when everything is blocked', () => {
    expect(driveWritesPossible({ defaultLevel: 'blocked', rules: [] })).toBe(false);
  });
});

describe('parseDrivePathConfig', () => {
  it('decodes a well-formed config', () => {
    const config = { defaultLevel: 'read', rules: [{ folderId: 'a', label: 'A', permission: 'write' }] };
    expect(parseDrivePathConfig(JSON.stringify(config))).toEqual(config);
  });

  it.each([
    ['unparseable JSON', '{not json'],
    ['an unknown default level', JSON.stringify({ defaultLevel: 'admin', rules: [] })],
    ['rules that are not an array', JSON.stringify({ defaultLevel: 'write', rules: {} })],
    ['a null rule', JSON.stringify({ defaultLevel: 'write', rules: [null] })],
    ['a rule with no level', JSON.stringify({ defaultLevel: 'write', rules: [{ folderId: 'a' }] })],
    ['a rule with an unknown level', JSON.stringify({ defaultLevel: 'write', rules: [{ folderId: 'a', permission: 'admin' }] })],
    ['a rule with no folder', JSON.stringify({ defaultLevel: 'write', rules: [{ permission: 'read' }] })],
  ])('returns null for %s', (_label, raw) => {
    expect(parseDrivePathConfig(raw)).toBeNull();
  });
});

describe('capDriveConfigAtRead', () => {
  it('lowers a write default and write rules to read', () => {
    expect(
      capDriveConfigAtRead({
        defaultLevel: 'write',
        rules: [
          { folderId: 'a', label: 'Acme', permission: 'write' },
          { folderId: 'b', permission: 'blocked' },
          { folderId: 'c', permission: 'read' },
        ],
      })
    ).toEqual({
      defaultLevel: 'read',
      rules: [
        { folderId: 'a', label: 'Acme', permission: 'read' },
        { folderId: 'b', permission: 'blocked' },
        { folderId: 'c', permission: 'read' },
      ],
    });
  });

  it('never raises a level: blocked stays blocked', () => {
    expect(capDriveConfigAtRead({ defaultLevel: 'blocked', rules: [] })).toEqual({ defaultLevel: 'blocked', rules: [] });
  });

  it('leaves no write anywhere', () => {
    const capped = capDriveConfigAtRead({ defaultLevel: 'write', rules: [{ folderId: 'a', permission: 'write' }] });
    expect(driveWritesPossible(capped)).toBe(false);
  });
});
