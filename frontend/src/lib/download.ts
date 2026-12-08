export function downloadBlob(data: Blob, filename: string): void {
  const url = URL.createObjectURL(data);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Retain Object URL for 60s so Windows save dialogs & disk streams complete safely
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 60000);
}

