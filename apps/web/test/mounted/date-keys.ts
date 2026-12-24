/** The keys for a date in the order this browser's date fields take them: it follows the computer, not the page. */
export async function dateKeys(page: any): Promise<(date: string) => string> {
  await page.evaluate(() => {
    const field = Object.assign(document.createElement('input'), { type: 'date', id: 'date-order' });
    document.body.append(field);
    field.focus();
  });
  await page.keyboard.type('01022026');
  const dayFirst = await page.evaluate(() => {
    const field = document.getElementById('date-order') as HTMLInputElement;
    field.remove();
    return field.value === '2026-02-01';
  });
  return (date) => {
    const [year, month, day] = date.split('-');
    return (dayFirst ? [day, month, year] : [month, day, year]).join('');
  };
}
