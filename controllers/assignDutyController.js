// controllers/assignments.js
const mongoose = require('mongoose');
const Faculty = require('../models/faculty');
const Hostel = require('../models/hostel');
const Group = require('../models/group');
const DutyAssignment = require('../models/dutyAssignment');
const {
    selectFacultiesForGroup,
    loadFacultyLastAssignmentData,
    mergeFacultyLastDutyIntoMaps,
    isWeekend,
} = require('../utils/facultySelection');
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
            excludedHostels = [],
            startFromWhereLeft = false,
            allowDuplicateEntries
        } = req.body;

        const shouldResolveDuplicates = allowDuplicateEntries !== true && allowDuplicateEntries !== 'true';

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

        /* -------- ROOM ASSIGNMENT: start from 1 unless startFromWhereLeft is true -------- */

        const hostelNames = hostels.map(h => h.name);
        const hostelState = new Map();

        if (startFromWhereLeft) {
            const lastAssignments = await DutyAssignment.aggregate([
                { $match: { hostel: { $in: hostelNames } } },
                { $sort: { date: -1, createdAt: -1 } },
                { $group: { _id: "$hostel", lastEndRoom: { $first: "$endRoom" } } }
            ]);
            const lastRoomMap = new Map();
            for (const row of lastAssignments) {
                lastRoomMap.set(row._id, row.lastEndRoom);
            }
            for (const h of hostels) {
                const lastRoom = lastRoomMap.get(h.name) || 0;
                hostelState.set(h.name, { ...h, nextRoom: lastRoom + 1 });
            }
        } else {
            for (const h of hostels) {
                hostelState.set(h.name, { ...h, nextRoom: 1 });
            }
        }

        /* -------- Faculty last-assignment data (for LRU, room range, weekend fairness) -------- */
        const facultyIds = faculties.map((f) => f._id);
        const {
            lastAssignmentMap,
            lastRoomRangeMap,
            lastWeekendMap,
        } = await loadFacultyLastAssignmentData(facultyIds, DutyAssignment);
        mergeFacultyLastDutyIntoMaps(
            faculties,
            lastAssignmentMap,
            lastRoomRangeMap,
            lastWeekendMap
        );

        const response = [];
        const bulkDutyOps = [];
        const facultyUpdates = new Map();

        session.startTransaction();

        let currentDate = new Date(start);
        let currentMonth = currentDate.getMonth();
        const alreadyAssignedThisMonth = new Set();

        for (let dayIndex = 0; dayIndex < totalDays; dayIndex++) {

            if (currentDate.getMonth() !== currentMonth) {
                alreadyAssignedThisMonth.clear();
                currentMonth = currentDate.getMonth();
            }

            const dateStr = currentDate.toISOString().split('T')[0];
            const alreadyAssignedToday = new Set();

            for (const group of groups) {

                const groupHostels = (group.hostelName || [])
                    .map(hn => hostelState.get(hn))
                    .filter(Boolean);

                if (!groupHostels.length) continue;

                const facultiesForDay = selectFacultiesForGroup({
                    group,
                    date: currentDate,
                    faculties,
                    lastAssignmentMap,
                    lastRoomRangeMap,
                    lastWeekendMap,
                    groupHostels,
                    planningDays: Math.max(1, totalDays - dayIndex),
                    alreadyAssignedToday,
                    alreadyAssignedThisMonth,
                    allowDuplicateEntries: !shouldResolveDuplicates,
                });

                const required = group.numberOfFacutlyPerDay;
                if (facultiesForDay.length < required) continue;

                facultiesForDay.forEach((f) =>
                    alreadyAssignedThisMonth.add(f._id.toString())
                );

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
                    const half = Math.floor(groupHostels.length / 2);
                    hostelBuckets = [
                        {
                            faculties: facultiesForDay.slice(0, 2),
                            hostels: groupHostels.slice(0, half)
                        },
                        {
                            faculties: facultiesForDay.slice(2, 4),
                            hostels: groupHostels.slice(half)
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

                        const remainingDays = Math.max(1, totalDays - dayIndex);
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
                        const numFaculty = bucket.faculties.length;
                        const split = Math.max(1, Math.ceil(totalRooms / numFaculty));

                        bucket.faculties.forEach((faculty, idx) => {
                            let fStart = startRoom + idx * split;
                            let fEnd = Math.min(fStart + split - 1, endRoom);
                            if (fStart > fEnd) {
                                fStart = startRoom;
                                fEnd = endRoom;
                            }

                            const roomRange = `${fStart}-${fEnd}`;
                            dayAssignment.facultyAssignments.push({
                                facultyId: faculty._id,
                                facultyName: faculty.name,
                                employeeCode: faculty.employeeCode,
                                title: faculty.title,
                                designation: faculty.designation,
                                orgUnit: faculty.orgUnit,
                                employeeGroup: faculty.employeeGroup,
                                gender: faculty.gender,
                                personalEmail: faculty.personalEmail,
                                officialEmail: faculty.officialEmail,
                                hostel: hostel.name,
                                roomRange
                            });

                            const fid = faculty._id.toString();
                            const dateMs = currentDate.getTime();
                            facultyUpdates.set(fid, {
                                lastDuty: {
                                    date: currentDate,
                                    hostel: hostel.name,
                                    roomAlloted: roomRange,
                                    numberOfRooms: fEnd - fStart + 1
                                },
                                ...(isWeekend(currentDate) && {
                                    lastWeekEndDuty: { date: currentDate }
                                })
                            });
                            lastAssignmentMap.set(fid, dateMs);
                            lastRoomRangeMap.set(fid, roomRange);
                            if (isWeekend(currentDate))
                                lastWeekendMap.set(fid, dateMs);
                        });

                        const toFacultyDoc = (f) =>
                            f
                                ? {
                                      id: f._id,
                                      name: f.name,
                                      employeeGroup: f.employeeGroup
                                  }
                                : null;

                        bulkDutyOps.push({
                            insertOne: {
                                document: {
                                    date: currentDate,
                                    group: group.name,
                                    hostel: hostel.name,
                                    startRoom,
                                    endRoom,
                                    roomRange: `${startRoom}-${endRoom}`,
                                    faculty1: toFacultyDoc(bucket.faculties[0]),
                                    faculty2: toFacultyDoc(bucket.faculties[1])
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

        if (facultyUpdates.size) {
            const facultyBulkOps = [];
            for (const [fid, update] of facultyUpdates) {
                facultyBulkOps.push({
                    updateOne: {
                        filter: { _id: fid },
                        update: { $set: update }
                    }
                });
            }
            await Faculty.bulkWrite(facultyBulkOps, { session });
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
