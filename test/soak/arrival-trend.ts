/** Least-squares growth with constant memory across the arrival window. */
export class ArrivalTrend {
  private samples = 0;
  private meanSeconds = 0;
  private meanValue = 0;
  private timeVariance = 0;
  private covariance = 0;

  add(seconds: number, value: number) {
    const elapsed = seconds - this.meanSeconds;
    this.samples++;
    this.meanSeconds += elapsed / this.samples;
    this.meanValue += (value - this.meanValue) / this.samples;
    this.timeVariance += elapsed * (seconds - this.meanSeconds);
    this.covariance += elapsed * (value - this.meanValue);
  }

  get perMinute() {
    return this.timeVariance > 0
      ? Math.round((this.covariance * 6000) / this.timeVariance) / 100
      : null;
  }
}
