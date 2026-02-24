const { convertAssignmentsToExcel } = require('../utils/convertAssignmentsToExcel');

/**
 * POST /api/duty/export_excel
 * Body: { assignments: [...], startDate, endDate, gender }
 * Returns Excel file with filename: "{startDate}-{endDate} {gender} Duty.xlsx"
 */
const exportAssignmentsToExcel = async (req, res) => {
    try {
        const { assignments, startDate, endDate, gender } = req.body;

        if (!assignments || !Array.isArray(assignments)) {
            return res.status(400).json({ message: 'assignments array is required' });
        }

        if (!startDate || !endDate) {
            return res.status(400).json({ message: 'startDate and endDate are required for the filename' });
        }

        const { buffer, fileName } = await convertAssignmentsToExcel(assignments, {
            startDate,
            endDate,
            gender
        });

        const safeName = (fileName || 'Duty').replace(/[<>:"/\\|?*]/g, '_');
        const encodedName = encodeURIComponent(safeName + '.xlsx');
        res.setHeader(
            'Content-Disposition',
            `attachment; filename="${safeName}.xlsx"; filename*=UTF-8''${encodedName}`
        );
        res.setHeader(
            'Content-Type',
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        );
        res.send(buffer);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
};

module.exports = { exportAssignmentsToExcel };
