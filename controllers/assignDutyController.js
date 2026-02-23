// controllers/assignments.js
const mongoose = require('mongoose');
const Faculty = require('../models/faculty');
const Hostel = require('../models/hostel');
const Group = require('../models/group');
const DutyAssignment = require('../models/dutyAssignment');

const PLANNING_DAYS = 30;

/** MAIN CONTROLLER */
const assignDuties = async (req, res) => {
    const session = await mongoose.startSession();

    try {
        const {
            startDate,
            endDate,
            gender,
            excludedGroups = [],
            excludedSchools = [],
            excludedHostels = []
        } = req.body;

        if (!startDate || !endDate || !gender) {
            return res.status(400).json({ message: "Missing required fields" });
        }

        const start = new Date(startDate);
        const end = new Date(endDate);
        const totalDays =
            Math.ceil((end - start) / (1000 * 60 * 60 * 24)) + 1;

        /** FETCH MASTER DATA */
        const groups = await Group.find({
            type: new RegExp(`^${gender}$`, 'i'),
            name: { $nin: excludedGroups }
        }).lean();

        const hostels = await Hostel.find({
            type: new RegExp(`^${gender}$`, 'i'),
            name: { $nin: excludedHostels }
        }).lean();

        const faculties = await Faculty.find({
            gender: new RegExp(`^${gender}$`, 'i'),
            orgUnit: { $nin: excludedSchools }
        }).lean();

        if (!groups.length || !hostels.length || !faculties.length) {
            return res.status(404).json({ message: "Insufficient data" });
        }

        /* -------- RESUME LOGIC (UNCHANGED, WORKING) -------- */

        const hostelNames = hostels.map(h => h.name);

        const lastAssignments = await DutyAssignment.aggregate([
            {
                $match: {
                    hostel: { $in: hostelNames }
                }
            },
            {
                $sort: {
                    date: -1,
                    createdAt: -1   // safety tie-breaker
                }
            },
            {
                $group: {
                    _id: "$hostel",
                    lastEndRoom: { $first: "$endRoom" }
                }
            }
        ]);

        const lastRoomMap = new Map();
        for (const row of lastAssignments) {
            lastRoomMap.set(row._id, row.lastEndRoom);
        }

        // console.log("Last Room Map:", lastRoomMap);

        const hostelState = new Map();
        for (const h of hostels) {
            const lastRoom = lastRoomMap.get(h.name) || 0;
            hostelState.set(h.name, {
                ...h,
                nextRoom: lastRoom + 1
            });
        }

        /* ------------------------------------------------------------------------------------- */

        const pickFacultiesForGroup = (group) =>
            faculties.slice(0, group.numberOfFacutlyPerDay);

        const response = [];
        const bulkDutyOps = [];

        session.startTransaction();

        let currentDate = new Date(start);

        for (let dayIndex = 0; dayIndex < totalDays; dayIndex++) {

            const dateStr = currentDate.toISOString().split('T')[0];

            for (const group of groups) {

                const groupHostels = (group.hostelName || [])
                    .map(hn => hostelState.get(hn))
                    .filter(Boolean);

                if (!groupHostels.length) continue;

                const facultiesForDay = pickFacultiesForGroup(group);
                const fCount = facultiesForDay.length;

                let groupEntry = response.find(g => g.groupName === group.name);
                if (!groupEntry) {
                    groupEntry = { groupName: group.name, assignments: [] };
                    response.push(groupEntry);
                }

                const dayAssignment = {
                    date: dateStr,
                    facultyAssignments: []
                };

                let hostelBuckets = [];
                if (fCount === 4) {
                    hostelBuckets = [
                        {
                            faculties: facultiesForDay.slice(0, 2),
                            hostels: groupHostels.slice(0, 2)
                        },
                        {
                            faculties: facultiesForDay.slice(2, 4),
                            hostels: groupHostels.slice(2)
                        }
                    ];
                } else {
                    hostelBuckets = [
                        { faculties: facultiesForDay, hostels: groupHostels }
                    ];
                }

                for (const bucket of hostelBuckets) {
                    for (const hostel of bucket.hostels) {

                        const assignedSoFar = hostel.nextRoom - 1;
                        const remainingRooms =
                            hostel.numberOfRooms - assignedSoFar;

                        if (remainingRooms <= 0) continue;

                        // 🔑 ONLY CHANGE IS HERE
                        const remainingDays = PLANNING_DAYS;

                        const roomsToday = Math.ceil(
                            remainingRooms / remainingDays
                        );

                        const startRoom = hostel.nextRoom;
                        const endRoom = Math.min(
                            hostel.nextRoom + roomsToday - 1,
                            hostel.numberOfRooms
                        );

                        hostel.nextRoom = endRoom + 1;

                        const totalRooms = endRoom - startRoom + 1;
                        const split = Math.ceil(
                            totalRooms / bucket.faculties.length
                        );

                        bucket.faculties.forEach((faculty, idx) => {
                            const fStart = startRoom + idx * split;
                            const fEnd = Math.min(fStart + split - 1, endRoom);
                            if (fStart > fEnd) return;

                            dayAssignment.facultyAssignments.push({
                                facultyId: faculty._id,
                                facultyName: faculty.name,
                                hostel: hostel.name,
                                roomRange: `${fStart}-${fEnd}`
                            });
                        });

                        bulkDutyOps.push({
                            insertOne: {
                                document: {
                                    date: currentDate,
                                    group: group.name,
                                    hostel: hostel.name,
                                    startRoom,
                                    endRoom,
                                    roomRange: `${startRoom}-${endRoom}`,
                                    faculty1: bucket.faculties[0] || null,
                                    faculty2: bucket.faculties[1] || null
                                }
                            }
                        });
                    }
                }

                if (dayAssignment.facultyAssignments.length) {
                    groupEntry.assignments.push(dayAssignment);
                }
            }

            currentDate.setDate(currentDate.getDate() + 1);
        }

        if (bulkDutyOps.length) {
            await DutyAssignment.bulkWrite(bulkDutyOps, { session });
        }

        await session.commitTransaction();
        session.endSession();

        return res.status(200).json(response);

    } catch (err) {
        await session.abortTransaction();
        session.endSession();
        console.error(err);
        return res.status(500).json({ error: err.message });
    }
};

module.exports = { assignDuties };
