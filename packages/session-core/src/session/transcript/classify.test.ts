import { describe, expect, it } from 'vitest';

import { applyImageCompressionOriginalPaths } from './classify';
import type { MediaRef } from '../../composer/media';

const UUID_A = 'f_aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const UUID_B = 'f_bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';

function image(name: string, extra: Partial<MediaRef> = {}): MediaRef {
  return { kind: 'image', fileId: `f_comp_${name}`, name, mime: 'image/jpeg', ...extra };
}

function reminder(uuid: string, name: string): string {
  return `/session/attachments/${uuid}-${name}`;
}

describe('applyImageCompressionOriginalPaths', () => {
  it('mixed compressed and plain images: a reminder for an already-matched image never leaks onto the plain one', () => {
    const big = image('big.png', { originalFileId: UUID_A });
    const small = image('small.png');
    const result = applyImageCompressionOriginalPaths(
      [big, small],
      [reminder(UUID_A, 'big.png')],
    );
    expect(result[0]).toBe(big);
    expect(result[1]).toBe(small);
    expect(result[1]).not.toHaveProperty('originalFileId');
  });

  it('binds reminders by exact sanitized name even when captions arrive out of media order', () => {
    const first = image('alpha.png');
    const second = image('beta.png');
    const result = applyImageCompressionOriginalPaths(
      [first, second],
      [reminder(UUID_B, 'beta.png'), reminder(UUID_A, 'alpha.png')],
    );
    expect(result[0]?.originalFileId).toBe(UUID_A);
    expect(result[1]?.originalFileId).toBe(UUID_B);
  });

  it('pairs same-named images in stable reminder order and consumes self-matched reminders first', () => {
    const firstPhoto = image('photo.png', { fileId: 'f_comp_first', originalFileId: UUID_A });
    const secondPhoto = image('photo.png', { fileId: 'f_comp_second' });
    const result = applyImageCompressionOriginalPaths(
      [firstPhoto, secondPhoto],
      [reminder(UUID_A, 'photo.png'), reminder(UUID_B, 'photo.png')],
    );
    expect(result[0]).toBe(firstPhoto);
    expect(result[1]?.originalFileId).toBe(UUID_B);

    const twoPlain = applyImageCompressionOriginalPaths(
      [image('photo.png', { fileId: 'f_comp_first' }), image('photo.png', { fileId: 'f_comp_second' })],
      [reminder(UUID_A, 'photo.png'), reminder(UUID_B, 'photo.png')],
    );
    expect(twoPlain[0]?.originalFileId).toBe(UUID_A);
    expect(twoPlain[1]?.originalFileId).toBe(UUID_B);
  });

  it('ignores reminders without a session-media uuid basename entirely', () => {
    const item = image('photo.png');
    const result = applyImageCompressionOriginalPaths(
      [item],
      ['/tmp/photo.png', '/session/attachments/photo.png'],
    );
    expect(result[0]).toBe(item);
    expect(result[0]).not.toHaveProperty('originalFileId');
  });

  it('rejects a uuid reminder whose trailing name does not match the media item', () => {
    const item = image('photo.png');
    const result = applyImageCompressionOriginalPaths(
      [item],
      [reminder(UUID_A, 'other.png')],
    );
    expect(result[0]).toBe(item);
    expect(result[0]).not.toHaveProperty('originalFileId');
  });

  it('never turns a compressed item into its own original', () => {
    const item = image('photo.png', { fileId: UUID_A });
    const result = applyImageCompressionOriginalPaths(
      [item],
      [reminder(UUID_A, 'photo.png')],
    );
    expect(result[0]).toBe(item);
    expect(result[0]?.originalFileId).toBeUndefined();
  });

  it('never fabricates host paths onto any media item', () => {
    const item = image('photo.png');
    const result = applyImageCompressionOriginalPaths(
      [item],
      [reminder(UUID_A, 'photo.png')],
    );
    expect(result[0]?.originalFileId).toBe(UUID_A);
    expect(result[0]).not.toHaveProperty('originalPath');
    expect(result[0]?.path).toBeUndefined();
  });
});
