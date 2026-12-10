export const attachmentLimits = Object.freeze({ count: 8, fileBytes: 2 * 1024 * 1024, totalBytes: 4 * 1024 * 1024 });

export const attachmentKey = name => name.normalize('NFC').toLowerCase();
export function validAttachmentName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 180 && name.trim() === name &&
    !/[\\/\u0000-\u001f\u007f]/u.test(name) && name !== '.' && name !== '..';
}
