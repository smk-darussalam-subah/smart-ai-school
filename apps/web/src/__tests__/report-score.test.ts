import { reportAverage } from '../app/dashboard/rapor/_components/report-score';

describe('rata-rata cetak rapor', () => {
  it('menyelaraskan angka dan terbilang setelah pembulatan', () => {
    expect(reportAverage([85, 90, 86])).toEqual({
      display: '87,0', words: 'Delapan Puluh Tujuh Koma Nol',
    });
    expect(reportAverage([89.94])?.display).toBe('89,9');
    expect(reportAverage([89.95])?.display).toBe('90,0');
    expect(reportAverage([100])?.words).toBe('Seratus Koma Nol');
    expect(reportAverage([11])?.words).toBe('Sebelas Koma Nol');
  });

  it('mempertahankan nilai nol yang sah dan menolak input yang rusak', () => {
    expect(reportAverage([0])?.display).toBe('0,0');
    expect(reportAverage([])).toBeNull();
    expect(reportAverage([90, Number.NaN])).toBeNull();
    expect(reportAverage([100.01])).toBeNull();
  });
});
