import { formatDoctorReport, readDoctorOption, runDoctorReport } from '../server/doctor.ts';

const report = await runDoctorReport({
  customCodexPath: readDoctorOption('codex-path'),
});
console.log(process.argv.slice(2).includes('--json') ? JSON.stringify(report, null, 2) : formatDoctorReport(report));
process.exitCode = report.ok ? 0 : 1;
