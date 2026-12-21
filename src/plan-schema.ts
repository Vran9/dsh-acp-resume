// Generated from dsh.plan/v1 JSON Schema.
export const planSchema = {
  "type": "object",
  "required": [
    "api_version",
    "id",
    "version",
    "mode",
    "inputs",
    "limits",
    "pipeline",
    "result"
  ],
  "properties": {
    "api_version": {
      "const": "dsh.plan/v1"
    },
    "id": {
      "type": "string",
      "pattern": "^[a-z][a-z0-9_]*$",
      "maxLength": 64
    },
    "version": {
      "type": "integer",
      "minimum": 1,
      "maximum": 2147483647
    },
    "mode": {
      "enum": [
        "fixed",
        "dynamic",
        "hybrid"
      ]
    },
    "inputs": {
      "type": "object",
      "propertyNames": {
        "type": "string",
        "pattern": "^[a-z][a-z0-9_]*$"
      },
      "minProperties": 1,
      "additionalProperties": {
        "type": "string",
        "pattern": "^[a-z][a-z0-9_]*\\.v[1-9][0-9]*$"
      }
    },
    "limits": {
      "type": "object",
      "required": [
        "max_calls",
        "max_rework",
        "max_depth"
      ],
      "properties": {
        "max_calls": {
          "type": "integer",
          "minimum": 1,
          "maximum": 256
        },
        "max_rework": {
          "type": "integer",
          "minimum": 0,
          "maximum": 8
        },
        "max_depth": {
          "type": "integer",
          "minimum": 1,
          "maximum": 2
        }
      },
      "additionalProperties": false
    },
    "pipeline": {
      "type": "object",
      "required": [
        "pattern",
        "stages"
      ],
      "properties": {
        "pattern": {
          "const": "combined_pipeline"
        },
        "stages": {
          "type": "array",
          "minItems": 1,
          "maxItems": 64,
          "items": {
            "oneOf": [
              {
                "type": "object",
                "required": [
                  "id",
                  "output",
                  "kind",
                  "agent"
                ],
                "properties": {
                  "id": {
                    "type": "string",
                    "pattern": "^[a-z][a-z0-9_]*$",
                    "maxLength": 64
                  },
                  "depends_on": {
                    "type": "array",
                    "minItems": 1,
                    "uniqueItems": true,
                    "items": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    }
                  },
                  "inputs": {
                    "type": "object",
                    "propertyNames": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    },
                    "minProperties": 1,
                    "additionalProperties": {
                      "type": "string",
                      "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|\\$literal\\..+|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                    }
                  },
                  "output": {
                    "type": "string",
                    "pattern": "^[a-z][a-z0-9_]*\\.v[1-9][0-9]*$"
                  },
                  "kind": {
                    "const": "member"
                  },
                  "agent": {
                    "type": "string",
                    "pattern": "^[a-z][a-z0-9_]*$"
                  },
                  "job_id": {
                    "type": "string",
                    "pattern": "^[a-z][a-z0-9_]*$"
                  },
                  "input_schema": {
                    "type": "object",
                    "description": "optional step-level input schema overriding the selected job contract"
                  },
                  "output_schema": {
                    "type": "object",
                    "description": "optional step-level output schema overriding the selected job contract"
                  },
                  "task": {
                    "type": "string",
                    "description": "optional constant task text; simple jobs use it as the task binding without explicit inputs"
                  },
                  "when": {
                    "description": "optional deterministic condition; when false, stage is marked skipped without invoking experts",
                    "oneOf": [
                      {
                        "type": "object",
                        "required": [
                          "ref",
                          "op"
                        ],
                        "properties": {
                          "ref": {
                            "type": "string",
                            "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                          },
                          "op": {
                            "enum": [
                              "eq",
                              "neq",
                              "in",
                              "not_in",
                              "exists",
                              "not_exists",
                              "gt",
                              "gte",
                              "lt",
                              "lte"
                            ]
                          },
                          "value": {}
                        },
                        "additionalProperties": false
                      },
                      {
                        "type": "object",
                        "required": [
                          "all"
                        ],
                        "properties": {
                          "all": {
                            "type": "array",
                            "minItems": 1,
                            "maxItems": 8,
                            "items": {
                              "type": "object",
                              "required": [
                                "ref",
                                "op"
                              ],
                              "properties": {
                                "ref": {
                                  "type": "string",
                                  "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                                },
                                "op": {
                                  "enum": [
                                    "eq",
                                    "neq",
                                    "in",
                                    "not_in",
                                    "exists",
                                    "not_exists",
                                    "gt",
                                    "gte",
                                    "lt",
                                    "lte"
                                  ]
                                },
                                "value": {}
                              },
                              "additionalProperties": false
                            }
                          }
                        },
                        "additionalProperties": false
                      },
                      {
                        "type": "object",
                        "required": [
                          "any"
                        ],
                        "properties": {
                          "any": {
                            "type": "array",
                            "minItems": 1,
                            "maxItems": 8,
                            "items": {
                              "type": "object",
                              "required": [
                                "ref",
                                "op"
                              ],
                              "properties": {
                                "ref": {
                                  "type": "string",
                                  "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                                },
                                "op": {
                                  "enum": [
                                    "eq",
                                    "neq",
                                    "in",
                                    "not_in",
                                    "exists",
                                    "not_exists",
                                    "gt",
                                    "gte",
                                    "lt",
                                    "lte"
                                  ]
                                },
                                "value": {}
                              },
                              "additionalProperties": false
                            }
                          }
                        },
                        "additionalProperties": false
                      }
                    ]
                  },
                  "allow_skipped_deps": {
                    "type": "array",
                    "minItems": 1,
                    "uniqueItems": true,
                    "items": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    }
                  },
                  "store_as_artifact": {
                    "type": "boolean",
                    "description": "store this stage output as a shared case artifact even when below the size threshold"
                  },
                  "readable_artifacts": {
                    "type": "array",
                    "minItems": 1,
                    "uniqueItems": true,
                    "items": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    },
                    "description": "optional artifact keys this stage is allowed to read from the shared case artifact index"
                  }
                },
                "additionalProperties": false
              },
              {
                "type": "object",
                "required": [
                  "id",
                  "inputs",
                  "output",
                  "kind",
                  "require"
                ],
                "properties": {
                  "id": {
                    "type": "string",
                    "pattern": "^[a-z][a-z0-9_]*$",
                    "maxLength": 64
                  },
                  "depends_on": {
                    "type": "array",
                    "minItems": 1,
                    "uniqueItems": true,
                    "items": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    }
                  },
                  "inputs": {
                    "type": "object",
                    "propertyNames": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    },
                    "minProperties": 1,
                    "additionalProperties": {
                      "type": "string",
                      "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|\\$literal\\..+|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                    }
                  },
                  "output": {
                    "type": "string",
                    "pattern": "^[a-z][a-z0-9_]*\\.v[1-9][0-9]*$"
                  },
                  "kind": {
                    "const": "gate"
                  },
                  "require": {
                    "const": "human"
                  },
                  "job_id": {
                    "type": "string",
                    "pattern": "^[a-z][a-z0-9_]*$"
                  },
                  "input_schema": {
                    "type": "object",
                    "description": "optional step-level input schema overriding the selected job contract"
                  },
                  "output_schema": {
                    "type": "object",
                    "description": "optional step-level output schema overriding the selected job contract"
                  },
                  "when": {
                    "description": "optional deterministic condition; when false, stage is marked skipped without invoking experts",
                    "oneOf": [
                      {
                        "type": "object",
                        "required": [
                          "ref",
                          "op"
                        ],
                        "properties": {
                          "ref": {
                            "type": "string",
                            "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                          },
                          "op": {
                            "enum": [
                              "eq",
                              "neq",
                              "in",
                              "not_in",
                              "exists",
                              "not_exists",
                              "gt",
                              "gte",
                              "lt",
                              "lte"
                            ]
                          },
                          "value": {}
                        },
                        "additionalProperties": false
                      },
                      {
                        "type": "object",
                        "required": [
                          "all"
                        ],
                        "properties": {
                          "all": {
                            "type": "array",
                            "minItems": 1,
                            "maxItems": 8,
                            "items": {
                              "type": "object",
                              "required": [
                                "ref",
                                "op"
                              ],
                              "properties": {
                                "ref": {
                                  "type": "string",
                                  "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                                },
                                "op": {
                                  "enum": [
                                    "eq",
                                    "neq",
                                    "in",
                                    "not_in",
                                    "exists",
                                    "not_exists",
                                    "gt",
                                    "gte",
                                    "lt",
                                    "lte"
                                  ]
                                },
                                "value": {}
                              },
                              "additionalProperties": false
                            }
                          }
                        },
                        "additionalProperties": false
                      },
                      {
                        "type": "object",
                        "required": [
                          "any"
                        ],
                        "properties": {
                          "any": {
                            "type": "array",
                            "minItems": 1,
                            "maxItems": 8,
                            "items": {
                              "type": "object",
                              "required": [
                                "ref",
                                "op"
                              ],
                              "properties": {
                                "ref": {
                                  "type": "string",
                                  "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                                },
                                "op": {
                                  "enum": [
                                    "eq",
                                    "neq",
                                    "in",
                                    "not_in",
                                    "exists",
                                    "not_exists",
                                    "gt",
                                    "gte",
                                    "lt",
                                    "lte"
                                  ]
                                },
                                "value": {}
                              },
                              "additionalProperties": false
                            }
                          }
                        },
                        "additionalProperties": false
                      }
                    ]
                  },
                  "allow_skipped_deps": {
                    "type": "array",
                    "minItems": 1,
                    "uniqueItems": true,
                    "items": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    }
                  },
                  "store_as_artifact": {
                    "type": "boolean",
                    "description": "store this stage output as a shared case artifact even when below the size threshold"
                  },
                  "readable_artifacts": {
                    "type": "array",
                    "minItems": 1,
                    "uniqueItems": true,
                    "items": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    },
                    "description": "optional artifact keys this stage is allowed to read from the shared case artifact index"
                  },
                  "approval_scope": {
                    "type": "array",
                    "minItems": 1,
                    "uniqueItems": true,
                    "items": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    },
                    "description": "optional gate input keys that must be bound byte-identically by a high-risk write member"
                  }
                },
                "additionalProperties": false
              },
              {
                "type": "object",
                "required": [
                  "id",
                  "inputs",
                  "output",
                  "kind",
                  "allowed_agents",
                  "allowed_patterns",
                  "max_calls"
                ],
                "properties": {
                  "id": {
                    "type": "string",
                    "pattern": "^[a-z][a-z0-9_]*$",
                    "maxLength": 64
                  },
                  "depends_on": {
                    "type": "array",
                    "minItems": 1,
                    "uniqueItems": true,
                    "items": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    }
                  },
                  "inputs": {
                    "type": "object",
                    "propertyNames": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    },
                    "minProperties": 1,
                    "additionalProperties": {
                      "type": "string",
                      "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|\\$literal\\..+|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                    }
                  },
                  "output": {
                    "type": "string",
                    "pattern": "^[a-z][a-z0-9_]*\\.v[1-9][0-9]*$"
                  },
                  "kind": {
                    "const": "planning_slot"
                  },
                  "allowed_agents": {
                    "type": "array",
                    "minItems": 1,
                    "uniqueItems": true,
                    "items": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    }
                  },
                  "allowed_patterns": {
                    "type": "array",
                    "minItems": 1,
                    "uniqueItems": true,
                    "items": {
                      "enum": [
                        "member",
                        "parallel_channels",
                        "team_of_reviewers",
                        "builder_verifier"
                      ]
                    }
                  },
                  "max_calls": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 64
                  },
                  "job_id": {
                    "type": "string",
                    "pattern": "^[a-z][a-z0-9_]*$"
                  },
                  "input_schema": {
                    "type": "object",
                    "description": "optional step-level input schema overriding the selected job contract"
                  },
                  "output_schema": {
                    "type": "object",
                    "description": "optional step-level output schema overriding the selected job contract"
                  },
                  "when": {
                    "description": "optional deterministic condition; when false, stage is marked skipped without invoking experts",
                    "oneOf": [
                      {
                        "type": "object",
                        "required": [
                          "ref",
                          "op"
                        ],
                        "properties": {
                          "ref": {
                            "type": "string",
                            "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                          },
                          "op": {
                            "enum": [
                              "eq",
                              "neq",
                              "in",
                              "not_in",
                              "exists",
                              "not_exists",
                              "gt",
                              "gte",
                              "lt",
                              "lte"
                            ]
                          },
                          "value": {}
                        },
                        "additionalProperties": false
                      },
                      {
                        "type": "object",
                        "required": [
                          "all"
                        ],
                        "properties": {
                          "all": {
                            "type": "array",
                            "minItems": 1,
                            "maxItems": 8,
                            "items": {
                              "type": "object",
                              "required": [
                                "ref",
                                "op"
                              ],
                              "properties": {
                                "ref": {
                                  "type": "string",
                                  "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                                },
                                "op": {
                                  "enum": [
                                    "eq",
                                    "neq",
                                    "in",
                                    "not_in",
                                    "exists",
                                    "not_exists",
                                    "gt",
                                    "gte",
                                    "lt",
                                    "lte"
                                  ]
                                },
                                "value": {}
                              },
                              "additionalProperties": false
                            }
                          }
                        },
                        "additionalProperties": false
                      },
                      {
                        "type": "object",
                        "required": [
                          "any"
                        ],
                        "properties": {
                          "any": {
                            "type": "array",
                            "minItems": 1,
                            "maxItems": 8,
                            "items": {
                              "type": "object",
                              "required": [
                                "ref",
                                "op"
                              ],
                              "properties": {
                                "ref": {
                                  "type": "string",
                                  "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                                },
                                "op": {
                                  "enum": [
                                    "eq",
                                    "neq",
                                    "in",
                                    "not_in",
                                    "exists",
                                    "not_exists",
                                    "gt",
                                    "gte",
                                    "lt",
                                    "lte"
                                  ]
                                },
                                "value": {}
                              },
                              "additionalProperties": false
                            }
                          }
                        },
                        "additionalProperties": false
                      }
                    ]
                  },
                  "allow_skipped_deps": {
                    "type": "array",
                    "minItems": 1,
                    "uniqueItems": true,
                    "items": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    }
                  },
                  "store_as_artifact": {
                    "type": "boolean",
                    "description": "store this stage output as a shared case artifact even when below the size threshold"
                  },
                  "readable_artifacts": {
                    "type": "array",
                    "minItems": 1,
                    "uniqueItems": true,
                    "items": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    },
                    "description": "optional artifact keys this stage is allowed to read from the shared case artifact index"
                  },
                  "max_stages": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 6,
                    "description": "maximum stages allowed in a dynamically compiled planning subplan (default 4)"
                  }
                },
                "additionalProperties": false
              },
              {
                "type": "object",
                "required": [
                  "id",
                  "inputs",
                  "output",
                  "pattern",
                  "agents",
                  "join"
                ],
                "properties": {
                  "id": {
                    "type": "string",
                    "pattern": "^[a-z][a-z0-9_]*$",
                    "maxLength": 64
                  },
                  "depends_on": {
                    "type": "array",
                    "minItems": 1,
                    "uniqueItems": true,
                    "items": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    }
                  },
                  "inputs": {
                    "type": "object",
                    "propertyNames": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    },
                    "minProperties": 1,
                    "additionalProperties": {
                      "type": "string",
                      "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|\\$literal\\..+|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                    }
                  },
                  "output": {
                    "type": "string",
                    "pattern": "^[a-z][a-z0-9_]*\\.v[1-9][0-9]*$"
                  },
                  "pattern": {
                    "const": "parallel_channels"
                  },
                  "agents": {
                    "type": "array",
                    "minItems": 2,
                    "uniqueItems": true,
                    "items": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    }
                  },
                  "join": {
                    "const": "all"
                  },
                  "optional_agents": {
                    "type": "array",
                    "minItems": 1,
                    "uniqueItems": true,
                    "items": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    }
                  },
                  "job_id": {
                    "type": "string",
                    "pattern": "^[a-z][a-z0-9_]*$"
                  },
                  "input_schema": {
                    "type": "object",
                    "description": "optional step-level input schema overriding the selected job contract"
                  },
                  "output_schema": {
                    "type": "object",
                    "description": "optional step-level output schema overriding the selected job contract"
                  },
                  "when": {
                    "description": "optional deterministic condition; when false, stage is marked skipped without invoking experts",
                    "oneOf": [
                      {
                        "type": "object",
                        "required": [
                          "ref",
                          "op"
                        ],
                        "properties": {
                          "ref": {
                            "type": "string",
                            "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                          },
                          "op": {
                            "enum": [
                              "eq",
                              "neq",
                              "in",
                              "not_in",
                              "exists",
                              "not_exists",
                              "gt",
                              "gte",
                              "lt",
                              "lte"
                            ]
                          },
                          "value": {}
                        },
                        "additionalProperties": false
                      },
                      {
                        "type": "object",
                        "required": [
                          "all"
                        ],
                        "properties": {
                          "all": {
                            "type": "array",
                            "minItems": 1,
                            "maxItems": 8,
                            "items": {
                              "type": "object",
                              "required": [
                                "ref",
                                "op"
                              ],
                              "properties": {
                                "ref": {
                                  "type": "string",
                                  "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                                },
                                "op": {
                                  "enum": [
                                    "eq",
                                    "neq",
                                    "in",
                                    "not_in",
                                    "exists",
                                    "not_exists",
                                    "gt",
                                    "gte",
                                    "lt",
                                    "lte"
                                  ]
                                },
                                "value": {}
                              },
                              "additionalProperties": false
                            }
                          }
                        },
                        "additionalProperties": false
                      },
                      {
                        "type": "object",
                        "required": [
                          "any"
                        ],
                        "properties": {
                          "any": {
                            "type": "array",
                            "minItems": 1,
                            "maxItems": 8,
                            "items": {
                              "type": "object",
                              "required": [
                                "ref",
                                "op"
                              ],
                              "properties": {
                                "ref": {
                                  "type": "string",
                                  "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                                },
                                "op": {
                                  "enum": [
                                    "eq",
                                    "neq",
                                    "in",
                                    "not_in",
                                    "exists",
                                    "not_exists",
                                    "gt",
                                    "gte",
                                    "lt",
                                    "lte"
                                  ]
                                },
                                "value": {}
                              },
                              "additionalProperties": false
                            }
                          }
                        },
                        "additionalProperties": false
                      }
                    ]
                  },
                  "allow_skipped_deps": {
                    "type": "array",
                    "minItems": 1,
                    "uniqueItems": true,
                    "items": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    }
                  },
                  "store_as_artifact": {
                    "type": "boolean",
                    "description": "store this stage output as a shared case artifact even when below the size threshold"
                  },
                  "readable_artifacts": {
                    "type": "array",
                    "minItems": 1,
                    "uniqueItems": true,
                    "items": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    },
                    "description": "optional artifact keys this stage is allowed to read from the shared case artifact index"
                  }
                },
                "additionalProperties": false
              },
              {
                "type": "object",
                "required": [
                  "id",
                  "inputs",
                  "output",
                  "pattern",
                  "agents",
                  "join"
                ],
                "properties": {
                  "id": {
                    "type": "string",
                    "pattern": "^[a-z][a-z0-9_]*$",
                    "maxLength": 64
                  },
                  "depends_on": {
                    "type": "array",
                    "minItems": 1,
                    "uniqueItems": true,
                    "items": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    }
                  },
                  "inputs": {
                    "type": "object",
                    "propertyNames": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    },
                    "minProperties": 1,
                    "additionalProperties": {
                      "type": "string",
                      "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|\\$literal\\..+|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                    }
                  },
                  "output": {
                    "type": "string",
                    "pattern": "^[a-z][a-z0-9_]*\\.v[1-9][0-9]*$"
                  },
                  "pattern": {
                    "const": "team_of_reviewers"
                  },
                  "agents": {
                    "type": "array",
                    "minItems": 2,
                    "uniqueItems": true,
                    "items": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    }
                  },
                  "join": {
                    "const": "all"
                  },
                  "optional_agents": {
                    "type": "array",
                    "minItems": 1,
                    "uniqueItems": true,
                    "items": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    }
                  },
                  "job_id": {
                    "type": "string",
                    "pattern": "^[a-z][a-z0-9_]*$"
                  },
                  "input_schema": {
                    "type": "object",
                    "description": "optional step-level input schema overriding the selected job contract"
                  },
                  "output_schema": {
                    "type": "object",
                    "description": "optional step-level output schema overriding the selected job contract"
                  },
                  "when": {
                    "description": "optional deterministic condition; when false, stage is marked skipped without invoking experts",
                    "oneOf": [
                      {
                        "type": "object",
                        "required": [
                          "ref",
                          "op"
                        ],
                        "properties": {
                          "ref": {
                            "type": "string",
                            "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                          },
                          "op": {
                            "enum": [
                              "eq",
                              "neq",
                              "in",
                              "not_in",
                              "exists",
                              "not_exists",
                              "gt",
                              "gte",
                              "lt",
                              "lte"
                            ]
                          },
                          "value": {}
                        },
                        "additionalProperties": false
                      },
                      {
                        "type": "object",
                        "required": [
                          "all"
                        ],
                        "properties": {
                          "all": {
                            "type": "array",
                            "minItems": 1,
                            "maxItems": 8,
                            "items": {
                              "type": "object",
                              "required": [
                                "ref",
                                "op"
                              ],
                              "properties": {
                                "ref": {
                                  "type": "string",
                                  "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                                },
                                "op": {
                                  "enum": [
                                    "eq",
                                    "neq",
                                    "in",
                                    "not_in",
                                    "exists",
                                    "not_exists",
                                    "gt",
                                    "gte",
                                    "lt",
                                    "lte"
                                  ]
                                },
                                "value": {}
                              },
                              "additionalProperties": false
                            }
                          }
                        },
                        "additionalProperties": false
                      },
                      {
                        "type": "object",
                        "required": [
                          "any"
                        ],
                        "properties": {
                          "any": {
                            "type": "array",
                            "minItems": 1,
                            "maxItems": 8,
                            "items": {
                              "type": "object",
                              "required": [
                                "ref",
                                "op"
                              ],
                              "properties": {
                                "ref": {
                                  "type": "string",
                                  "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                                },
                                "op": {
                                  "enum": [
                                    "eq",
                                    "neq",
                                    "in",
                                    "not_in",
                                    "exists",
                                    "not_exists",
                                    "gt",
                                    "gte",
                                    "lt",
                                    "lte"
                                  ]
                                },
                                "value": {}
                              },
                              "additionalProperties": false
                            }
                          }
                        },
                        "additionalProperties": false
                      }
                    ]
                  },
                  "allow_skipped_deps": {
                    "type": "array",
                    "minItems": 1,
                    "uniqueItems": true,
                    "items": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    }
                  },
                  "store_as_artifact": {
                    "type": "boolean",
                    "description": "store this stage output as a shared case artifact even when below the size threshold"
                  },
                  "readable_artifacts": {
                    "type": "array",
                    "minItems": 1,
                    "uniqueItems": true,
                    "items": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    },
                    "description": "optional artifact keys this stage is allowed to read from the shared case artifact index"
                  }
                },
                "additionalProperties": false
              },
              {
                "type": "object",
                "required": [
                  "id",
                  "inputs",
                  "output",
                  "pattern",
                  "builder",
                  "verifier",
                  "verifier_inputs",
                  "session",
                  "on_reject"
                ],
                "properties": {
                  "id": {
                    "type": "string",
                    "pattern": "^[a-z][a-z0-9_]*$",
                    "maxLength": 64
                  },
                  "depends_on": {
                    "type": "array",
                    "minItems": 1,
                    "uniqueItems": true,
                    "items": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    }
                  },
                  "inputs": {
                    "type": "object",
                    "propertyNames": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    },
                    "minProperties": 1,
                    "additionalProperties": {
                      "type": "string",
                      "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|\\$literal\\..+|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                    }
                  },
                  "output": {
                    "type": "string",
                    "pattern": "^[a-z][a-z0-9_]*\\.v[1-9][0-9]*$"
                  },
                  "pattern": {
                    "const": "builder_verifier"
                  },
                  "builder": {
                    "type": "string",
                    "pattern": "^[a-z][a-z0-9_]*$"
                  },
                  "verifier": {
                    "type": "string",
                    "pattern": "^[a-z][a-z0-9_]*$"
                  },
                  "verifier_inputs": {
                    "type": "object",
                    "required": [
                      "candidate",
                      "evidence"
                    ],
                    "properties": {
                      "candidate": {
                        "const": "$candidate"
                      },
                      "evidence": {
                        "type": "string",
                        "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|\\$literal\\..+|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                      }
                    },
                    "additionalProperties": false
                  },
                  "session": {
                    "const": "fresh"
                  },
                  "on_reject": {
                    "const": "request_decision"
                  },
                  "max_local_retries": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": 2,
                    "default": 0
                  },
                  "job_id": {
                    "type": "string",
                    "pattern": "^[a-z][a-z0-9_]*$"
                  },
                  "input_schema": {
                    "type": "object",
                    "description": "optional step-level input schema overriding the selected job contract"
                  },
                  "output_schema": {
                    "type": "object",
                    "description": "optional step-level output schema overriding the selected job contract"
                  },
                  "when": {
                    "description": "optional deterministic condition; when false, stage is marked skipped without invoking experts",
                    "oneOf": [
                      {
                        "type": "object",
                        "required": [
                          "ref",
                          "op"
                        ],
                        "properties": {
                          "ref": {
                            "type": "string",
                            "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                          },
                          "op": {
                            "enum": [
                              "eq",
                              "neq",
                              "in",
                              "not_in",
                              "exists",
                              "not_exists",
                              "gt",
                              "gte",
                              "lt",
                              "lte"
                            ]
                          },
                          "value": {}
                        },
                        "additionalProperties": false
                      },
                      {
                        "type": "object",
                        "required": [
                          "all"
                        ],
                        "properties": {
                          "all": {
                            "type": "array",
                            "minItems": 1,
                            "maxItems": 8,
                            "items": {
                              "type": "object",
                              "required": [
                                "ref",
                                "op"
                              ],
                              "properties": {
                                "ref": {
                                  "type": "string",
                                  "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                                },
                                "op": {
                                  "enum": [
                                    "eq",
                                    "neq",
                                    "in",
                                    "not_in",
                                    "exists",
                                    "not_exists",
                                    "gt",
                                    "gte",
                                    "lt",
                                    "lte"
                                  ]
                                },
                                "value": {}
                              },
                              "additionalProperties": false
                            }
                          }
                        },
                        "additionalProperties": false
                      },
                      {
                        "type": "object",
                        "required": [
                          "any"
                        ],
                        "properties": {
                          "any": {
                            "type": "array",
                            "minItems": 1,
                            "maxItems": 8,
                            "items": {
                              "type": "object",
                              "required": [
                                "ref",
                                "op"
                              ],
                              "properties": {
                                "ref": {
                                  "type": "string",
                                  "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                                },
                                "op": {
                                  "enum": [
                                    "eq",
                                    "neq",
                                    "in",
                                    "not_in",
                                    "exists",
                                    "not_exists",
                                    "gt",
                                    "gte",
                                    "lt",
                                    "lte"
                                  ]
                                },
                                "value": {}
                              },
                              "additionalProperties": false
                            }
                          }
                        },
                        "additionalProperties": false
                      }
                    ]
                  },
                  "allow_skipped_deps": {
                    "type": "array",
                    "minItems": 1,
                    "uniqueItems": true,
                    "items": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    }
                  },
                  "store_as_artifact": {
                    "type": "boolean",
                    "description": "store this stage output as a shared case artifact even when below the size threshold"
                  },
                  "readable_artifacts": {
                    "type": "array",
                    "minItems": 1,
                    "uniqueItems": true,
                    "items": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    },
                    "description": "optional artifact keys this stage is allowed to read from the shared case artifact index"
                  }
                },
                "additionalProperties": false
              },
              {
                "type": "object",
                "required": [
                  "id",
                  "inputs",
                  "output",
                  "pattern",
                  "integrity"
                ],
                "properties": {
                  "id": {
                    "type": "string",
                    "pattern": "^[a-z][a-z0-9_]*$",
                    "maxLength": 64
                  },
                  "depends_on": {
                    "type": "array",
                    "minItems": 1,
                    "uniqueItems": true,
                    "items": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    }
                  },
                  "inputs": {
                    "type": "object",
                    "required": [
                      "source"
                    ],
                    "properties": {
                      "source": {
                        "type": "string",
                        "pattern": "^\\$input\\.[a-z][a-z0-9_]*$"
                      }
                    },
                    "additionalProperties": false
                  },
                  "output": {
                    "type": "string",
                    "pattern": "^[a-z][a-z0-9_]*\\.v[1-9][0-9]*$"
                  },
                  "pattern": {
                    "const": "verbatim_relay"
                  },
                  "integrity": {
                    "const": "sha256"
                  },
                  "job_id": {
                    "type": "string",
                    "pattern": "^[a-z][a-z0-9_]*$"
                  },
                  "input_schema": {
                    "type": "object",
                    "description": "optional step-level input schema overriding the selected job contract"
                  },
                  "output_schema": {
                    "type": "object",
                    "description": "optional step-level output schema overriding the selected job contract"
                  },
                  "when": {
                    "description": "optional deterministic condition; when false, stage is marked skipped without invoking experts",
                    "oneOf": [
                      {
                        "type": "object",
                        "required": [
                          "ref",
                          "op"
                        ],
                        "properties": {
                          "ref": {
                            "type": "string",
                            "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                          },
                          "op": {
                            "enum": [
                              "eq",
                              "neq",
                              "in",
                              "not_in",
                              "exists",
                              "not_exists",
                              "gt",
                              "gte",
                              "lt",
                              "lte"
                            ]
                          },
                          "value": {}
                        },
                        "additionalProperties": false
                      },
                      {
                        "type": "object",
                        "required": [
                          "all"
                        ],
                        "properties": {
                          "all": {
                            "type": "array",
                            "minItems": 1,
                            "maxItems": 8,
                            "items": {
                              "type": "object",
                              "required": [
                                "ref",
                                "op"
                              ],
                              "properties": {
                                "ref": {
                                  "type": "string",
                                  "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                                },
                                "op": {
                                  "enum": [
                                    "eq",
                                    "neq",
                                    "in",
                                    "not_in",
                                    "exists",
                                    "not_exists",
                                    "gt",
                                    "gte",
                                    "lt",
                                    "lte"
                                  ]
                                },
                                "value": {}
                              },
                              "additionalProperties": false
                            }
                          }
                        },
                        "additionalProperties": false
                      },
                      {
                        "type": "object",
                        "required": [
                          "any"
                        ],
                        "properties": {
                          "any": {
                            "type": "array",
                            "minItems": 1,
                            "maxItems": 8,
                            "items": {
                              "type": "object",
                              "required": [
                                "ref",
                                "op"
                              ],
                              "properties": {
                                "ref": {
                                  "type": "string",
                                  "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                                },
                                "op": {
                                  "enum": [
                                    "eq",
                                    "neq",
                                    "in",
                                    "not_in",
                                    "exists",
                                    "not_exists",
                                    "gt",
                                    "gte",
                                    "lt",
                                    "lte"
                                  ]
                                },
                                "value": {}
                              },
                              "additionalProperties": false
                            }
                          }
                        },
                        "additionalProperties": false
                      }
                    ]
                  },
                  "allow_skipped_deps": {
                    "type": "array",
                    "minItems": 1,
                    "uniqueItems": true,
                    "items": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    }
                  },
                  "store_as_artifact": {
                    "type": "boolean",
                    "description": "store this stage output as a shared case artifact even when below the size threshold"
                  },
                  "readable_artifacts": {
                    "type": "array",
                    "minItems": 1,
                    "uniqueItems": true,
                    "items": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    },
                    "description": "optional artifact keys this stage is allowed to read from the shared case artifact index"
                  }
                },
                "additionalProperties": false
              },
              {
                "type": "object",
                "required": [
                  "id",
                  "inputs",
                  "output",
                  "pattern",
                  "agents",
                  "distinct_families",
                  "anonymous",
                  "allow_self_review",
                  "rounds"
                ],
                "properties": {
                  "id": {
                    "type": "string",
                    "pattern": "^[a-z][a-z0-9_]*$",
                    "maxLength": 64
                  },
                  "depends_on": {
                    "type": "array",
                    "minItems": 1,
                    "uniqueItems": true,
                    "items": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    }
                  },
                  "inputs": {
                    "type": "object",
                    "propertyNames": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    },
                    "minProperties": 1,
                    "additionalProperties": {
                      "type": "string",
                      "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|\\$literal\\..+|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                    }
                  },
                  "output": {
                    "type": "string",
                    "pattern": "^[a-z][a-z0-9_]*\\.v[1-9][0-9]*$"
                  },
                  "pattern": {
                    "const": "council_of_models"
                  },
                  "agents": {
                    "type": "array",
                    "minItems": 3,
                    "uniqueItems": true,
                    "items": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    }
                  },
                  "distinct_families": {
                    "const": true
                  },
                  "anonymous": {
                    "const": true
                  },
                  "allow_self_review": {
                    "const": false
                  },
                  "rounds": {
                    "const": 1
                  },
                  "job_id": {
                    "type": "string",
                    "pattern": "^[a-z][a-z0-9_]*$"
                  },
                  "input_schema": {
                    "type": "object",
                    "description": "optional step-level input schema overriding the selected job contract"
                  },
                  "output_schema": {
                    "type": "object",
                    "description": "optional step-level output schema overriding the selected job contract"
                  },
                  "when": {
                    "description": "optional deterministic condition; when false, stage is marked skipped without invoking experts",
                    "oneOf": [
                      {
                        "type": "object",
                        "required": [
                          "ref",
                          "op"
                        ],
                        "properties": {
                          "ref": {
                            "type": "string",
                            "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                          },
                          "op": {
                            "enum": [
                              "eq",
                              "neq",
                              "in",
                              "not_in",
                              "exists",
                              "not_exists",
                              "gt",
                              "gte",
                              "lt",
                              "lte"
                            ]
                          },
                          "value": {}
                        },
                        "additionalProperties": false
                      },
                      {
                        "type": "object",
                        "required": [
                          "all"
                        ],
                        "properties": {
                          "all": {
                            "type": "array",
                            "minItems": 1,
                            "maxItems": 8,
                            "items": {
                              "type": "object",
                              "required": [
                                "ref",
                                "op"
                              ],
                              "properties": {
                                "ref": {
                                  "type": "string",
                                  "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                                },
                                "op": {
                                  "enum": [
                                    "eq",
                                    "neq",
                                    "in",
                                    "not_in",
                                    "exists",
                                    "not_exists",
                                    "gt",
                                    "gte",
                                    "lt",
                                    "lte"
                                  ]
                                },
                                "value": {}
                              },
                              "additionalProperties": false
                            }
                          }
                        },
                        "additionalProperties": false
                      },
                      {
                        "type": "object",
                        "required": [
                          "any"
                        ],
                        "properties": {
                          "any": {
                            "type": "array",
                            "minItems": 1,
                            "maxItems": 8,
                            "items": {
                              "type": "object",
                              "required": [
                                "ref",
                                "op"
                              ],
                              "properties": {
                                "ref": {
                                  "type": "string",
                                  "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                                },
                                "op": {
                                  "enum": [
                                    "eq",
                                    "neq",
                                    "in",
                                    "not_in",
                                    "exists",
                                    "not_exists",
                                    "gt",
                                    "gte",
                                    "lt",
                                    "lte"
                                  ]
                                },
                                "value": {}
                              },
                              "additionalProperties": false
                            }
                          }
                        },
                        "additionalProperties": false
                      }
                    ]
                  },
                  "allow_skipped_deps": {
                    "type": "array",
                    "minItems": 1,
                    "uniqueItems": true,
                    "items": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    }
                  },
                  "store_as_artifact": {
                    "type": "boolean",
                    "description": "store this stage output as a shared case artifact even when below the size threshold"
                  },
                  "readable_artifacts": {
                    "type": "array",
                    "minItems": 1,
                    "uniqueItems": true,
                    "items": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    },
                    "description": "optional artifact keys this stage is allowed to read from the shared case artifact index"
                  }
                },
                "additionalProperties": false
              },
              {
                "type": "object",
                "required": [
                  "id",
                  "inputs",
                  "output",
                  "pattern",
                  "agent",
                  "count",
                  "workspace",
                  "test_suite",
                  "selection",
                  "on_tie"
                ],
                "properties": {
                  "id": {
                    "type": "string",
                    "pattern": "^[a-z][a-z0-9_]*$",
                    "maxLength": 64
                  },
                  "depends_on": {
                    "type": "array",
                    "minItems": 1,
                    "uniqueItems": true,
                    "items": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    }
                  },
                  "inputs": {
                    "type": "object",
                    "propertyNames": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    },
                    "minProperties": 1,
                    "additionalProperties": {
                      "type": "string",
                      "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|\\$literal\\..+|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                    }
                  },
                  "output": {
                    "type": "string",
                    "pattern": "^[a-z][a-z0-9_]*\\.v[1-9][0-9]*$"
                  },
                  "pattern": {
                    "const": "best_of_n"
                  },
                  "agent": {
                    "type": "string",
                    "pattern": "^[a-z][a-z0-9_]*$"
                  },
                  "count": {
                    "type": "integer",
                    "minimum": 2,
                    "maximum": 8
                  },
                  "workspace": {
                    "const": "isolated"
                  },
                  "test_suite": {
                    "type": "string",
                    "pattern": "^[a-z][a-z0-9_]*$"
                  },
                  "selection": {
                    "const": "highest_passing"
                  },
                  "on_tie": {
                    "const": "request_decision"
                  },
                  "job_id": {
                    "type": "string",
                    "pattern": "^[a-z][a-z0-9_]*$"
                  },
                  "input_schema": {
                    "type": "object",
                    "description": "optional step-level input schema overriding the selected job contract"
                  },
                  "output_schema": {
                    "type": "object",
                    "description": "optional step-level output schema overriding the selected job contract"
                  },
                  "when": {
                    "description": "optional deterministic condition; when false, stage is marked skipped without invoking experts",
                    "oneOf": [
                      {
                        "type": "object",
                        "required": [
                          "ref",
                          "op"
                        ],
                        "properties": {
                          "ref": {
                            "type": "string",
                            "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                          },
                          "op": {
                            "enum": [
                              "eq",
                              "neq",
                              "in",
                              "not_in",
                              "exists",
                              "not_exists",
                              "gt",
                              "gte",
                              "lt",
                              "lte"
                            ]
                          },
                          "value": {}
                        },
                        "additionalProperties": false
                      },
                      {
                        "type": "object",
                        "required": [
                          "all"
                        ],
                        "properties": {
                          "all": {
                            "type": "array",
                            "minItems": 1,
                            "maxItems": 8,
                            "items": {
                              "type": "object",
                              "required": [
                                "ref",
                                "op"
                              ],
                              "properties": {
                                "ref": {
                                  "type": "string",
                                  "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                                },
                                "op": {
                                  "enum": [
                                    "eq",
                                    "neq",
                                    "in",
                                    "not_in",
                                    "exists",
                                    "not_exists",
                                    "gt",
                                    "gte",
                                    "lt",
                                    "lte"
                                  ]
                                },
                                "value": {}
                              },
                              "additionalProperties": false
                            }
                          }
                        },
                        "additionalProperties": false
                      },
                      {
                        "type": "object",
                        "required": [
                          "any"
                        ],
                        "properties": {
                          "any": {
                            "type": "array",
                            "minItems": 1,
                            "maxItems": 8,
                            "items": {
                              "type": "object",
                              "required": [
                                "ref",
                                "op"
                              ],
                              "properties": {
                                "ref": {
                                  "type": "string",
                                  "pattern": "^(\\$input\\.[a-z][a-z0-9_]*(\\.[a-zA-Z0-9_]+){0,5}|[a-z][a-z0-9_]*\\.output(\\.[a-zA-Z0-9_]+){0,5})$"
                                },
                                "op": {
                                  "enum": [
                                    "eq",
                                    "neq",
                                    "in",
                                    "not_in",
                                    "exists",
                                    "not_exists",
                                    "gt",
                                    "gte",
                                    "lt",
                                    "lte"
                                  ]
                                },
                                "value": {}
                              },
                              "additionalProperties": false
                            }
                          }
                        },
                        "additionalProperties": false
                      }
                    ]
                  },
                  "allow_skipped_deps": {
                    "type": "array",
                    "minItems": 1,
                    "uniqueItems": true,
                    "items": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    }
                  },
                  "store_as_artifact": {
                    "type": "boolean",
                    "description": "store this stage output as a shared case artifact even when below the size threshold"
                  },
                  "readable_artifacts": {
                    "type": "array",
                    "minItems": 1,
                    "uniqueItems": true,
                    "items": {
                      "type": "string",
                      "pattern": "^[a-z][a-z0-9_]*$"
                    },
                    "description": "optional artifact keys this stage is allowed to read from the shared case artifact index"
                  }
                },
                "additionalProperties": false
              }
            ]
          }
        }
      },
      "additionalProperties": false
    },
    "result": {
      "type": "string",
      "pattern": "^[a-z][a-z0-9_]*\\.output$"
    }
  },
  "additionalProperties": false,
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "DSH plan v1 - proposed authoring subset"
}
