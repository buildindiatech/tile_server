import User from "./user.model.js";

import ApiError from "../../utils/ApiError.js";
import { getPagination, buildMeta } from "../../utils/pagination.js";
import { escapeRegExp } from "../../utils/regex.js";

export const createUser = async (payload) => {
  const existingUser = await User.findOne({
    email: payload.email,
  });

  if (existingUser) {
    throw ApiError.conflict("Email already exists");
  }

  const user = await User.create(payload);

  return user;
};

const USER_SORTS = Object.freeze({ newest: "-createdAt -_id", oldest: "createdAt _id", name: "name _id" });

export const getAllUsers = async (query) => {
  const { page, limit, skip } = getPagination(query);

  const filter = {};

  if (query.role) {
    filter.role = query.role;
  }

  if (query.status) {
    filter.isActive = query.status === "active";
  }

  if (query.search) {
    // Escaped: search text is matched literally, never interpreted as a pattern.
    const pattern = escapeRegExp(query.search);

    filter.$or = [
      {
        name: {
          $regex: pattern,
          $options: "i",
        },
      },
      {
        email: {
          $regex: pattern,
          $options: "i",
        },
      },
    ];
  }

  const [users, total] = await Promise.all([User.find(filter).skip(skip).limit(limit).sort(USER_SORTS[query.sort] || USER_SORTS.newest), User.countDocuments(filter)]);

  return {
    users,
    meta: buildMeta(total, page, limit),
  };
};

export const getUserById = async (id) => {
  const user = await User.findById(id);

  if (!user) {
    throw ApiError.notFound("User not found");
  }

  return user;
};

export const updateProfile = async (userId, updates) => {
  const user = await User.findByIdAndUpdate(userId, updates, {
    returnDocument: "after",
    runValidators: true,
  });

  if (!user) {
    throw ApiError.notFound("User not found");
  }

  return user;
};

/** Admin: change another account's name or email. */
export const updateUserProfile = async (id, updates) => {
  if (updates.email) {
    const existing = await User.findOne({ email: updates.email.toLowerCase(), _id: { $ne: id } });

    if (existing) {
      throw ApiError.conflict("Email already exists");
    }
  }

  const user = await User.findByIdAndUpdate(id, updates, {
    returnDocument: "after",
    runValidators: true,
  });

  if (!user) {
    throw ApiError.notFound("User not found");
  }

  return user;
};

export const updateAvatar = async (userId, avatarPath) => {
  const user = await User.findByIdAndUpdate(
    userId,
    {
      avatar: avatarPath,
    },
    {
      returnDocument: "after",
      runValidators: true,
    },
  );

  if (!user) {
    throw ApiError.notFound("User not found");
  }

  return user;
};

export const updateUserRole = async (id, role) => {
  const user = await User.findByIdAndUpdate(
    id,
    {
      role,
    },
    {
      returnDocument: "after",
      runValidators: true,
    },
  );

  if (!user) {
    throw ApiError.notFound("User not found");
  }

  return user;
};

export const toggleUserStatus = async (id) => {
  const user = await User.findById(id);

  if (!user) {
    throw ApiError.notFound("User not found");
  }

  user.isActive = !user.isActive;

  await user.save();

  return user;
};

export const deleteUser = async (id) => {
  const user = await User.findByIdAndDelete(id);

  if (!user) {
    throw ApiError.notFound("User not found");
  }

  return user;
};
