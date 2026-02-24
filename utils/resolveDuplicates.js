const { isTeaching, isNonTeaching } = require('./facultySelection');

const parseRoomCount = (roomRange) => {
    if (!roomRange || typeof roomRange !== 'string') return 0;
    const m = roomRange.match(/^(\d+)-(\d+)$/);
    return m ? parseInt(m[2], 10) - parseInt(m[1], 10) + 1 : 0;
};

/**
 * Build map: employeeCode -> [{ groupName, date, roomLoad, entries }]
 * entries = array of facultyAssignment indices in that (group, date)
 */
const findDuplicates = (response) => {
    const byEmployee = new Map();

    for (const group of response) {
        for (const day of group.assignments || []) {
            const date = day.date;
            let roomLoad = 0;
            const seenRanges = new Set();
            for (const a of day.facultyAssignments || []) {
                const key = `${a.hostel}-${a.roomRange}`;
                if (!seenRanges.has(key)) {
                    roomLoad += parseRoomCount(a.roomRange);
                    seenRanges.add(key);
                }
            }

            const byFacultyInDay = new Map();
            (day.facultyAssignments || []).forEach((a, idx) => {
                const code = (a.employeeCode || '').toString().trim() || (a.facultyId && a.facultyId.toString());
                if (!code || code === '') return;
                const fid = a.facultyId ? a.facultyId.toString() : null;
                if (!byFacultyInDay.has(code)) {
                    byFacultyInDay.set(code, { roomLoad, indices: [], facultyId: fid, entries: [] });
                }
                const rec = byFacultyInDay.get(code);
                rec.indices.push(idx);
                rec.entries.push(a);
            });

            for (const [code, rec] of byFacultyInDay) {
                if (!byEmployee.has(code)) byEmployee.set(code, []);
                byEmployee.get(code).push({
                    groupName: group.groupName,
                    date,
                    roomLoad: rec.roomLoad,
                    indices: rec.indices,
                    entries: rec.entries,
                    facultyId: rec.facultyId,
                });
            }
        }
    }

    const duplicates = [];
    for (const [code, occurrences] of byEmployee) {
        if (code && occurrences.length > 1) {
            duplicates.push({ employeeCode: code, occurrences });
        }
    }
    return duplicates;
};

const findReplacement = (opts) => {
    const {
        faculties,
        groupSchool,
        excludeIds,
        slotType,
        assignmentCountMap,
        lastAssignmentMap,
    } = opts;

    const matchSchool = (f) =>
        (f.orgUnit || '').toString().trim().toLowerCase() ===
        (groupSchool || '').toString().trim().toLowerCase();

    const teaching = faculties.filter((f) => isTeaching(f));
    const nonTeaching = faculties.filter((f) => isNonTeaching(f));
    const pool = slotType === 'teaching'
        ? (teaching.length ? teaching : faculties)
        : (nonTeaching.length ? nonTeaching : faculties);

    const sameSchool = pool.filter(matchSchool);
    const otherSchool = pool.filter((f) => !matchSchool(f));
    const ordered = sameSchool.length ? [...sameSchool, ...otherSchool] : pool;

    let eligible = ordered.filter((f) => {
        const fid = f._id.toString();
        if (excludeIds.has(fid)) return false;
        return true;
    });

    if (!eligible.length) {
        eligible = faculties.filter((f) => !excludeIds.has(f._id.toString()));
    }
    if (!eligible.length) return null;

    eligible.sort((a, b) => {
        const aId = a._id.toString();
        const bId = b._id.toString();
        const aCount = assignmentCountMap.get(aId) || 0;
        const bCount = assignmentCountMap.get(bId) || 0;
        if (aCount !== bCount) return aCount - bCount;
        const aDate = lastAssignmentMap.get(aId) || 0;
        const bDate = lastAssignmentMap.get(bId) || 0;
        return aDate - bDate;
    });

    return eligible[0];
};

/**
 * Resolve duplicate faculty across groups. Keep in most-needed place (highest room load),
 * replace in others with best available faculty.
 */
const resolveDuplicates = (response, faculties, groups, lastAssignmentMap) => {
    const groupMap = new Map(groups.map((g) => [g.name, g]));
    const facultyByCode = new Map(faculties.map((f) => [String(f.employeeCode || '').trim(), f]));

    const assignmentCountMap = new Map();
    const updateCount = (fid, delta) => {
        assignmentCountMap.set(fid, (assignmentCountMap.get(fid) || 0) + delta);
    };

    for (const group of response) {
        for (const day of group.assignments || []) {
            for (const a of day.facultyAssignments || []) {
                const fid = a.facultyId ? a.facultyId.toString() : null;
                if (fid) updateCount(fid, 1);
            }
        }
    }

    const duplicates = findDuplicates(response);

    for (const { employeeCode, occurrences } of duplicates) {
        occurrences.sort((a, b) => b.roomLoad - a.roomLoad);
        const keep = occurrences[0];
        const replaceList = occurrences.slice(1);

        const replacedFaculty = facultyByCode.get(employeeCode);
        const slotType = replacedFaculty && isTeaching(replacedFaculty) ? 'teaching' : 'non-teaching';

        for (const rep of replaceList) {
            const groupEntry = response.find((g) => g.groupName === rep.groupName);
            if (!groupEntry) continue;

            const dayAssignment = groupEntry.assignments.find((a) => a.date === rep.date);
            if (!dayAssignment || !dayAssignment.facultyAssignments) continue;

            const excludeIds = new Set(
                dayAssignment.facultyAssignments.map((a) =>
                    a.facultyId ? a.facultyId.toString() : null
                ).filter(Boolean)
            );

            const group = groupMap.get(rep.groupName);
            const replacement = findReplacement({
                faculties,
                groupSchool: group?.school,
                excludeIds,
                slotType,
                assignmentCountMap,
                lastAssignmentMap,
            });

            if (!replacement) continue;

            const replacementId = replacement._id.toString();
            const replacementData = {
                facultyId: replacement._id,
                facultyName: replacement.name,
                employeeCode: replacement.employeeCode,
                title: replacement.title,
                designation: replacement.designation,
                orgUnit: replacement.orgUnit,
                employeeGroup: replacement.employeeGroup,
                gender: replacement.gender,
                personalEmail: replacement.personalEmail,
                officialEmail: replacement.officialEmail,
            };

            for (const idx of rep.indices) {
                const entry = dayAssignment.facultyAssignments[idx];
                if (entry && (entry.employeeCode === employeeCode || entry.facultyId?.toString() === rep.facultyId)) {
                    dayAssignment.facultyAssignments[idx] = {
                        ...entry,
                        ...replacementData,
                        hostel: entry.hostel,
                        roomRange: entry.roomRange,
                    };
                }
            }

            updateCount(rep.facultyId, -1);
            updateCount(replacementId, 1);
        }
    }

    return response;
};

module.exports = { resolveDuplicates };
