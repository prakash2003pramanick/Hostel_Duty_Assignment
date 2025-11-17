// controllers/assignments.js
const mongoose = require('mongoose');
const Faculty = require('../models/faculty');
const Hostel = require('../models/hostel');
const Group = require('../models/group');
const DutyAssignment = require('../models/dutyAssignment');
const xlsx = require('xlsx');
const fs = require('fs');
const path = require('path');
const { totalmem } = require('os');

/** Main assignment */
const assignDuties = async (req, res) => {
    const session = await mongoose.startSession();
    try {
        const { startDate, endDate, gender, excludedGroups = [], excludedSchools = [], excludedHostels = [] } = req.body;
        if (!startDate || !endDate || !gender) return res.status(400).json({ message: "Missing fields" });
        const start = new Date(startDate), end = new Date(endDate);
        const totalDays = Math.ceil((end - start) / (1000 * 60 * 60 * 24)) + 1;
        let startPointer = start;

        console.log(`Assigning duties from ${start.toDateString()} to ${end.toDateString()} for gender ${gender}`);

        // ............................... Helper functions ...............................


        const groups = await Group.find({ type: new RegExp(`^${gender}$`, 'i'), name: { $nin: excludedGroups } }).lean();
        if (!groups.length) return res.status(404).json({ message: "No groups" });
        // console.log(`Found ${groups} groups for assignment`);

        const hostels = await Hostel.find({ type: new RegExp(`^${gender}$`, 'i'), name: { $nin: excludedHostels } }).lean();
        if (!hostels.length) return res.status(404).json({ message: "No hostels" });
        // console.log(`Found ${hostels} hostels for assignment`);

        const faculties = await Faculty.find({ gender: new RegExp(`^${gender}$`, 'i'), orgUnit: { $nin: excludedSchools } });
        if (!faculties.length) return res.status(404).json({ message: "No faculty" });
        // console.log(`Found ${faculties} faculties for assignment`);


        // Filter faculties into buckets by school
        const facultyBucketsTeaching = new Map();
        const facultyBucketsNonTeaching = new Map();
        for (const f of faculties) {
            const bucketMap = (f.employeeGroup.toUpperCase() === 'TEACHING') ? facultyBucketsTeaching : facultyBucketsNonTeaching;
            if (!bucketMap.has(f.orgUnit)) bucketMap.set(f.orgUnit, []);
            bucketMap.get(f.orgUnit).push(f);
        }

        // Sort each bucket by lastDuty date (oldest first)
        for (const bucket of facultyBucketsTeaching.values()) {
            bucket.sort((a, b) => {
                const dateA = a.lastDuty?.date || new Date(0);
                const dateB = b.lastDuty?.date || new Date(0);
                return dateA - dateB;
            });
        }
        for (const bucket of facultyBucketsNonTeaching.values()) {
            bucket.sort((a, b) => {
                const dateA = a.lastDuty?.date || new Date(0);
                const dateB = b.lastDuty?.date || new Date(0);
                return dateA - dateB;
            });
        }
        // print the first 1 of each bucket
        console.log("Faculty Buckets Teaching after sorting by lastDuty:");
        for (const [school, bucket] of facultyBucketsTeaching.entries()) {
            console.log(`School: ${school}, Faculty Count: ${bucket.length}, Oldest Duty: ${bucket[0]?.lastDuty?.date || 'N/A'}`);
        }
        console.log("Faculty Buckets Non-Teaching after sorting by lastDuty:");
        for (const [school, bucket] of facultyBucketsNonTeaching.entries()) {
            console.log(`School: ${school}, Faculty Count: ${bucket.length}, Oldest Duty: ${bucket[0]?.lastDuty?.date || 'N/A'}`);
        }

        // Start transaction
        session.startTransaction();

        const bulkDutyOps = [];
        const facultyLastDutyMap = new Map();
        const assignmentsByGroup = {};

        // run a loop from start to end date
        for (let dayIndex = 0; dayIndex < totalDays; dayIndex++) {
            const currentDate = new Date(startPointer);
            console.log(`Assigning duties for date: ${currentDate.toDateString()}`);

            for (const g of groups) {
                const hostelsForGroup = hostels.filter(h => (g.hostelName || []).includes(h.name));
                console.log(`Group: ${g.name}, Hostels available: ${hostelsForGroup.length}`);
                // print each hostel name
                for (const hostel of hostelsForGroup) {
                    console.log(`Hostel: ${hostel.name}`);
                }

                if (!hostelsForGroup.length) continue;
                //return
                // return res.status(400).json({ message: `lets see till here ${g.name}` });

                // Rotate hostels for fairness
                // const hostel = hostelsForGroup[dayIndex % hostelsForGroup.length];

                // // Determine room slice for the day
                // const roomsPerDay = Math.floor((hostel.numberOfRooms || 0) / (g.numberOfFacutlyPerDay || 1));
                // let startRoom = (dayIndex * roomsPerDay) % (hostel.numberOfRooms || 1);
                // let endRoom = startRoom + roomsPerDay - 1;
                // if (endRoom >= (hostel.numberOfRooms || 0)) {
                //     endRoom = (hostel.numberOfRooms || 0) - 1;
                // }

                // // usedToday avoids assigning same person twice in the same day (as another safety)
                // const usedToday = new Set();

                // const assignedFacultyObjects = [];
                // for (let fCount = 0; fCount < (g.numberOfFacutlyPerDay || 1); fCount++) {
                //     let faculty = pickFacultyOfType(facultyBuckets, hostel.associatedSchools || [], 'Teaching', usedToday)
                //         || pickFacultyOfType(facultyBuckets, hostel.nonAssociatedSchools || [], 'Teaching', usedToday)
                //         || pickFacultyOfType(facultyBuckets, hostel.associatedSchools || [], 'NonTeaching', usedToday)
                //         || pickFacultyOfType(facultyBuckets, hostel.nonAssociatedSchools || [], 'NonTeaching', usedToday)
                //         || pickAnyFaculty(facultyBuckets, usedToday);

                //     if (faculty) assignedFacultyObjects.push(faculty);
                // }

                // // transform to plain object for saving & excel
                // const facultyForDoc = assignedFacultyObjects.map(f => ({
                //     _id: f._id,
                //     employeeCode: f.employeeCode,
                //     title: f.title,
                //     name: f.name,
                //     designation: f.designation,
                //     orgUnit: f.orgUnit,
                //     employeeGroup: f.employeeGroup,
                // }));

                // const roomRange = `${startRoom}-${endRoom}`;
                // const doc = {
                //     school: facultyForDoc[0]?.orgUnit || "UNKNOWN",
                //     date: currentDate,
                //     group: g.name,
                //     hostel: hostel.name,
                //     startRoom,
                //     endRoom,
                //     roomRange,
                //     faculty: facultyForDoc
                // };

                // // queue insert op
                // bulkDutyOps.push({ insertOne: { document: doc } });

                // // mark faculty lastDuty for bulk update (and this acts as storage of removed faculty)
                // for (const f of facultyForDoc) {
                //     facultyLastDutyMap.set(String(f._id), {
                //         _id: f._id,
                //         date: currentDate,
                //         hostel: hostel.name,
                //         roomAlloted: roomRange,
                //         numberOfRooms: endRoom - startRoom + 1
                //     });
                // }

                // // build assignments JSON for excel generation
                // if (!assignmentsByGroup[g.name]) assignmentsByGroup[g.name] = [];
                // assignmentsByGroup[g.name].push({
                //     date: currentDate,
                //     hostel: hostel.name,
                //     roomRange,
                //     faculty: facultyForDoc
                // });
            } // end groups

            // move to next day
            startPointer.setDate(startPointer.getDate() + 1);
        } // end date loop

        return res.status(400).json({ message: `lets see till here` });

        const bulkFacultyOps = [];
        for (const [fid, lastDuty] of facultyLastDutyMap.entries()) {
            bulkFacultyOps.push({
                updateOne: {
                    filter: { _id: lastDuty._id },
                    update: { $set: { lastDuty: { date: lastDuty.date, hostel: lastDuty.hostel, roomAlloted: lastDuty.roomAlloted, numberOfRooms: lastDuty.numberOfRooms } } }
                }
            });
        }

        // write in bulk (outside loops) — attach session
        if (bulkDutyOps.length) await DutyAssignment.bulkWrite(bulkDutyOps, { session });
        if (bulkFacultyOps.length) await Faculty.bulkWrite(bulkFacultyOps, { session });

        await session.commitTransaction();
        session.endSession();

        // convert to Excel and send download
        const filePath = assignmentsToExcel(assignmentsByGroup);
        return res.download(filePath, "assignments.xlsx", (err) => {
            // best-effort cleanup
            try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch (e) { /* ignore */ }
            if (err) console.error("download error:", err);
        });

    } catch (err) {
        await session.abortTransaction().catch(() => { });
        session.endSession();
        console.error(err);
        return res.status(500).json({ ok: false, error: err.message || String(err) });
    }
};

module.exports = { assignDuties };
