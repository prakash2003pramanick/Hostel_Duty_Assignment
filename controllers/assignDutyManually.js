const dutyAssignment = require("../models/dutyAssignment");
const faculty = require("../models/faculty");

/** Manual assignment (unchanged) */
const calculateRoomCount = (range) => { const [s, e] = range.split('-').map(Number); return e - s + 1; };

const assignDutiesManually = async (req, res) => {
    try {
        let assignments = req.body; if (!assignments || typeof assignments !== 'object') return res.status(400).json({ error: "Invalid input" });
        if (!Array.isArray(assignments)) assignments = [assignments];
        if (!assignments.length) return res.status(400).json({ error: "Empty" });
        const bulkDutyOps = [], bulkFacultyOps = [];
        for (const entry of assignments) {
            const { faculty1Id, faculty2Id, hostelName, date, range } = entry;
            if (!faculty1Id || !faculty2Id || !hostelName || !date || !range)
                return res.status(400).json({ error: "Missing fields" });
            const dutyDate = new Date(date);
            if (isNaN(dutyDate))
                return res.status(400).json({ error: "Invalid date" });
            const [f1, f2] = await Promise.all([Faculty.findOne({ employeeCode: faculty1Id }), Faculty.findOne({ employeeCode: faculty2Id })]);
            if (!f1 || !f2)
                return res.status(400).json({ error: "Invalid faculty" });
            bulkDutyOps.push({ insertOne: { document: { school: f1.orgUnit || "UNKNOWN", date: dutyDate, hostel: hostelName, roomRange: range, faculty1: { id: f1._id, name: f1.name, employeeGroup: f1.employeeGroup }, faculty2: { id: f2._id, name: f2.name, employeeGroup: f2.employeeGroup } } } });
            [f1, f2].forEach(f => { bulkFacultyOps.push({ updateOne: { filter: { _id: f._id }, update: { $set: { lastDuty: { date: dutyDate, hostel: hostelName, roomAlloted: range, numberOfRooms: calculateRoomCount(range) } } } } }); });
        }
        if (bulkDutyOps.length) await dutyAssignment.bulkWrite(bulkDutyOps);
        if (bulkFacultyOps.length) await faculty.bulkWrite(bulkFacultyOps);
        return res.json({ message: "Duties assigned manually" });
    } catch (err) { console.error(err); return res.status(500).json({ error: err.message }); }
}

module.exports = { assignDutiesManually };