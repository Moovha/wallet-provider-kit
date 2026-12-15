import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

/** Sample the fixture worker over one reporting interval. */
export function monitorSoakWorker() {
  const delay = monitorEventLoopDelay({ resolution: 20 });
  let previousLoop = performance.eventLoopUtilization();
  let previousCpu = process.cpuUsage();
  let previousTime = performance.now();
  delay.enable();
  return {
    sample() {
      const loop = performance.eventLoopUtilization();
      const cpu = process.cpuUsage();
      const now = performance.now();
      const samples = delay.count;
      const result = {
        elapsedMilliseconds: now - previousTime,
        cpuMilliseconds:
          (cpu.user + cpu.system - previousCpu.user - previousCpu.system) /
          1000,
        utilization: performance.eventLoopUtilization(loop, previousLoop)
          .utilization,
        samples,
        p99DelayMilliseconds: samples ? delay.percentile(99) / 1_000_000 : null,
        maximumDelayMilliseconds: samples ? delay.max / 1_000_000 : null,
      };
      previousLoop = loop;
      previousCpu = cpu;
      previousTime = now;
      delay.reset();
      return result;
    },
    close() {
      delay.disable();
    },
  };
}
