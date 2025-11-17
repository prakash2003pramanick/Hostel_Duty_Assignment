const Faculty = require('../models/faculty');
const XLSX = require('xlsx');
const moment = require('moment');
const dutyAssignment = require('../models/dutyAssignment');

const generateFacultyDutyFrequency = async (req, res) => {
    try {
        const { year } = req.body;

        if (!year) {
            return res.status(400).json({ message: 'Year is required' });
        }

        const faculties = await Faculty.find({}).lean();

        // Prepare data rows
        const data = [];

        // Header row
        const header = [
            'Faculty Name',
            'Faculty ID',
            'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
            'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'
        ];
        data.push(header);

        // Each faculty
        faculties.forEach(faculty => {
            const monthlyCount = Array(12).fill(0);

            if (faculty.lastDuty && faculty.lastDuty.length) {
                faculty.lastDuty.forEach(duty => {
                    const dutyDate = new Date(duty.date);
                    if (dutyDate.getFullYear() === parseInt(year)) {
                        const monthIndex = dutyDate.getMonth(); // 0 = January
                        monthlyCount[monthIndex]++;
                    }
                });
            }

            const row = [
                faculty.name,
                faculty._id.toString(),
                ...monthlyCount
            ];

            data.push(row);
        });

        // Create workbook and worksheet
        const worksheet = XLSX.utils.aoa_to_sheet(data);
        const workbook = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(workbook, worksheet, 'FacultyDutyReport');

        // Write to buffer
        const excelBuffer = XLSX.write(workbook, { bookType: 'xlsx', type: 'buffer' });

        // Send file to client
        res.setHeader('Content-Disposition', `attachment; filename=Faculty_Duty_Report_${year}.xlsx`);
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.send(excelBuffer);

    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Internal server error', error: error.message });
    }
};

const generateFacultyDutyReport = async (req, res) => {
    try {
        const { empCode } = req.params;
        if (!empCode) return res.status(400).json({ message: 'Employee code is required' });

        const pipeline = [
            // only documents where faculty array contains the empCode
            { $match: { "faculty.employeeCode": empCode } },

            // compute index of the matching faculty object inside the faculty array
            {
                $addFields: {
                    matchIndex: { $indexOfArray: ["$faculty.employeeCode", empCode] }
                }
            },

            // sort documents by date ascending (oldest first). If you want newest first, use -1.
            { $sort: { date: 1, matchIndex: 1 } },

            // reorder faculty array to put the matching element first (if present)
            {
                $addFields: {
                    faculty: {
                        $let: {
                            vars: { idx: "$matchIndex", arr: "$faculty" },
                            in: {
                                $cond: [
                                    { $lt: ["$$idx", 0] }, // if not found, leave as-is
                                    "$$arr",
                                    {
                                        $concatArrays: [
                                            [{ $arrayElemAt: ["$$arr", "$$idx"] }],
                                            {
                                                $filter: {
                                                    input: "$$arr",
                                                    as: "f",
                                                    cond: { $ne: ["$$f.employeeCode", empCode] }
                                                }
                                            }
                                        ]
                                    }
                                ]
                            }
                        }
                    }
                }
            },

            // drop helper field
            { $project: { matchIndex: 0 } }
        ];

        const history = await dutyAssignment.aggregate(pipeline).allowDiskUse(true);
        if (!history || history.length === 0) return res.status(404).json({ message: 'Faculty not found' });

        return res.status(200).json({ message: 'Faculty found', history });
    } catch (error) {
        console.error(error);
        return res.status(500).json({ message: 'Internal server error', error: error.message });
    }
};

module.exports = { generateFacultyDutyFrequency, generateFacultyDutyReport };
